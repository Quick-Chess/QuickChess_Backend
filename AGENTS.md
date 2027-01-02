# AGENTS.md — QuickChess backend

Context for anyone changing this repository: new contributors and AI coding assistants (Claude Code, Copilot, Cursor, Codex and others). Read this first; it links to the full docs instead of repeating them. The file-by-file reference is [docs/codebase-map.md](docs/codebase-map.md).

**Keep it current:** if a change makes anything here wrong (commands, folders, rules, flows), update this file in the same pull request.

## What this is

The game server of **QuickChess**: two people play a timed chess game in the browser through a shared link. No ratings, no matchmaking (yet).

- **This repo:** Express 5 HTTP API + a WebSocket server on the same port, TypeScript (strict, ESM), PostgreSQL through Drizzle.
- **Frontend:** [Quick-Chess/QuickChess_Frontend](https://github.com/Quick-Chess/QuickChess_Frontend) (Next.js static export + React; its zod schemas in `src/entities/*/model` mirror this repo's types by hand, see FE #39). End-to-end tests: [Quick-Chess/QuickChess_E2E](https://github.com/Quick-Chess/QuickChess_E2E).
- **Production:** API at `https://chess-api.quadtekk.in` (Node on AWS EC2 behind nginx, Neon Postgres); frontend at `https://chess.quadtekk.in` (AWS Amplify). **Every merge to `main` deploys automatically** (`.github/workflows/deploy.yml` → `scripts/deploy.sh`: build, migrate, `pm2 reload chess-api`, health check, rollback; GitHub issue #116, [docs/production-checklist.md](docs/production-checklist.md#automatic-deploys)).
- **Live games are in memory.** A restart, so **every deploy**, ends every game in progress (issues #4, #53–#55). This is accepted until #4 is done: deploys don't wait for games (DECISIONS.md Step 72). Finished games are saved to the database.
- **In progress:** better-auth for every login and session (epic #138: every session is better-auth's since #131, and its routes are the only way to sign up, in and out since #161; admins are better-auth users since #133, their dashboard moves into the frontend (FE #153); nothing of the old login is left since #137) and Play vs computer (epic #16). Check their issues before changing auth or the game flow.

## Commands

| Command                                 | What it does                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| `npm ci`                                | Install (Node 22+)                                                             |
| `npm run dev`                           | Start with reload (`tsx watch src/server.ts`) on `PORT` (3000)                 |
| `npm run check`                         | Everything CI checks except the build: typecheck, lint, format check, tests    |
| `npm test` / `npm test -- tests/unit/x` | Jest (ESM, `--experimental-vm-modules`); a path or `-t "name"` narrows it      |
| `npm run build` / `npm start`           | Compile to `dist/` (`tsconfig.build.json`) / run it                            |
| `npm run lint:fix` / `npm run format`   | Fix lint / format with Prettier                                                |
| `npm run db:generate`                   | After editing `src/db/schema/`: generate a migration in `drizzle/` (commit it) |
| `npm run db:migrate`                    | Apply migrations (your own Postgres only; never the shared test DB)            |
| `npm run db:cleanup-test`               | The nightly test-DB cleanup (run by a workflow, not by hand)                   |

**Setup:** `cp .env.example .env`, keep `USE_TEST_DATABASE=true`, set `BETTER_AUTH_SECRET` (32+ random characters) and the default admin (`ADMIN_USERNAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`: created at startup if missing), `npm run dev`. The frontend dev server (port 5173) proxies `/api` and `/ws` here.

## Architecture in one screen

```
src/server.ts      start: DB check → log saving → createApp → HTTP server → WebSocket on /ws/games/<id> → listen
                   every 4 h: remove stale waiting games; SIGINT/SIGTERM: graceful shutdown (10 s max)
src/app.ts         trust proxy = TRUST_PROXY_HOPS (#6, the client's IP behind nginx); middleware order: requestContext → requestLogger → helmet → cors → checkOrigin (CSRF)
                   → checkAppVersion → /api/auth/* (json + form, 100 kb, then better-auth) → json (100 kb)
                   → routes → notFound → errorHandler
auth/auth.ts       better-auth (epic #138): the one instance, /api/auth; every sign-up, sign-in, session,
                   sign-out (#131; the old /auth/* wrappers were removed in #161) and account deletion (#17)
routes/ → controllers/ → services/ → repositories/ → db/
          (HTTP only,    (rules,       (SQL behind an interface;
           zod parse)     no req/res)   swapped for in-memory fakes in tests)
websocket/         live games: ws-server.ts (connect, auth, rooms, messages, heartbeat), protocol.ts
game/              pure chess domain: types, chess-rules.ts (the ONLY chess.js user), clock maths, ids
engine/            the bot's Stockfish (#59): child processes over UCI behind the Engine interface;
                   lazy pool, move-before-hint queue, deadlines, crash-loop guard; BOT_ENGINE=fake in tests.
                   The bot's moves: services/bot-player.service.ts (#60), always through makeMove
                   (no draw offers in bot games, #185; retry once, then abortBotGame, #61)
lib/               auth (passwords, origins, app versions), errors, logger, request context, client-ip
config/env.ts      the ONLY place that reads process.env (zod-validated, fails fast at start)
drizzle/           generated SQL migrations (never edit an applied one)
tests/             unit/ (mirrors src/) and integration/ (HTTP via supertest, real WebSocket clients)
```

**HTTP routes:** `/health`, `/health/ready` · `/api/auth/*` (better-auth: `sign-up/email`, `email-otp/verify-email` and `email-otp/send-verification-otp` (#18), `sign-in/username`, `sign-in/email`, `get-session`, `sign-out`, `delete-user` (#17)) · `/games` (POST create, `GET /:id` its players only (#188), `DELETE /:id` cancel a waiting game; joining is the WebSocket's `join`, #222) · `/me`, `/me/game`, `/me/stats`, `/me/past-games`, `/me/past-games/:id` · `/app/version` · `/insights/summary|trends` (logged-in players, #106) · `/admin/session|live|logs|logs/summary|users` and `POST /admin/users/:username/ban|unban|end-sessions`, `POST /admin/test-email` (the admin API, `requireAdmin`: role `admin`, #133; used by the frontend's admin area, FE #153). Details: [docs/api.md](docs/api.md).

## Key flows

- **Session** (#131): a better-auth session, the httpOnly cookie `qc.session_token` (7 days, renewed by use; `qc.session_data` caches it for 5 minutes so most requests skip the DB). `requirePlayer` and the WebSocket read it through `services/players.service.ts` (`getAuth()`; tests install an in-memory instance). No session → `401 MISSING_TOKEN` / close `4401`: sign in again (no renewal step). One device per account: a sign-in/sign-up ends the user's other sessions (`session.create.after` hook in `auth.ts`). Every deleted session emits `session-ended` with a reason (`signed_out`, `signed_in_elsewhere`, `expired`, `banned`, `account_deleted`, `ended`; `services/session-events.ts`) (no WebSocket listens since #220: a game connection is checked only on connect and reconnect, and is never closed for its session, whatever ended it; the game's end closes it, or the same user opening the game elsewhere takes it over: `4410`). A replaced session's next request gets `401 SIGNED_IN_ELSEWHERE`. Sign-up, sign-in and sign-out are better-auth's routes only (`/api/auth/*`, its own error bodies `{ code, message }`); the old `/auth/*` wrappers were removed in #161.
- **Email verification** (#18; better-auth's email OTP plugin in `auth.ts`): sign-up creates the account without a session and emails a 6-digit code (10 minutes, stored as an HMAC). `email-otp/verify-email` with the right code sets `email_verified` and `verified_at` and signs the player in; 3 wrong tries use a code up; `email-otp/send-verification-otp` (Resend) sends a new one. Signing in before that with the right password → a new code and `403 EMAIL_NOT_VERIFIED` with `details: { email }`. Always on. On the test database (`USE_TEST_DATABASE=true`) every code is `TEST_VERIFICATION_CODE` in `src/db/test_db.config.ts`, `123456` (end-to-end tests, contributors); on any other it is random. Not an env variable.
- **Admins** (#133): normal better-auth users with `users.role = 'admin'` (better-auth's admin plugin; the same account can play). The default admin is created at startup from `ADMIN_*` in `.env` if no account has that username or email (`services/default-admin.service.ts`; a player holding it → an error is logged, nothing created). `requireAdmin` reads the session from the DB on every request (no 5-minute cache): `401 ADMIN_LOGIN_REQUIRED`, `403 NOT_AN_ADMIN`. Bans (`banned`, `ban_reason`, `ban_expires`): sign-in refused with `403 BANNED_USER`, sessions deleted; an open game socket stays, and a reconnect is refused (#220). The plugin's own HTTP routes are all off (`ADMIN_PLUGIN_PATHS`); `services/admin-users.service.ts` calls its functions.
- **Deleting an account** (#17): better-auth's `POST /api/auth/delete-user`, no password (`SESSION.freshAge: 0`), immediate. Its `beforeDelete` (`auth.ts`, `services/account-deletion.service.ts`): refused for an admin (`403 ADMIN_CANNOT_BE_DELETED`) a player with any game in memory, a finished one still being saved too (`409 GAME_IN_PROGRESS`, #232; nothing is ended for them) or anyone with a WebSocket open, playing or watching (`409 CONNECTED_TO_GAME`, #216; checked again just before the row is deleted); then its saved games against the computer are deleted (`deleteBotGamesOf`, #232) and the refusal is checked again. better-auth deletes the sessions, login account and user in one transaction (no socket is open: refused above; the database clears the user ids in its games against people, which are kept as they are, its username as the name). If that fails, the account stays without its computer games; a retry completes it. A save that finds an account gone (`saveFinishedGame`) is saved without the id, its name kept, or dropped for a computer game. Data export is GitHub issue #213.
- **Android app** (frontend #136): its page is served as `https://chess.quadtekk.in`, the website's address, so it uses the website's cookies for HTTP and WebSocket alike; no app-only route, header or token (the old token login was removed in #157). Its version comes from the User-Agent, `QuickChessAndroid/<version>` (#145, `lib/auth/app-client.ts`): apps older than `MIN_ANDROID_VERSION` → `426 UPGRADE_REQUIRED` (socket: `4426`; #100, `lib/auth/app-version.ts`).
- **Game lifecycle** (`services/game-manager.ts`: one `GameManager`, `gameManager`, holds the only games map and every action as a method, #217): `POST /games` creates a **waiting** game (creator's color) → the opponent opens its WebSocket, is offered the seat (`seat_available`) and sends `join` (#222; no HTTP join) → **active** (white must move within 60 s) → moves, draw offers, resign, clocks (10+0), disconnects (60 s to come back) → **finished**. At the end everyone gets the result; the game is saved, one attempt (`game-records.service.ts`); the players get `game_saved { saved }`; then it leaves memory and its connections close with `4000` (`saveThenRemove`, #221). While it is saved it stays, finished (actions: `GAME_OVER`; a new connection: the result). From then on it is read only from the database (`/me/past-games/:id`; a new connection gets `4404`). No rematch (#177).
- **One game per player** (#175): waiting or being played, against a person or the computer. The rules are pure functions in `services/game-eligibility.ts`: `createGameEligibility` (another game → `409 GAME_IN_PROGRESS` with `details: { gameId, status }`; then the server limits, `503 TOO_MANY_LIVE_GAMES` and for bot games `BOT_BUSY`) and `joinGameEligibility` (already in the game → opened unchanged; another game → `GAME_IN_PROGRESS`; both seats taken → `409 GAME_FULL`; otherwise the empty seat). A player's game is never cancelled for them. `GET /me/game`: that game or `null`.
- **Bot games** (#60–#62): `POST /games/bot` (`bots.service.ts` → `createBotGame`) creates an **active** game with the bot in a normal seat (`BOT_PLAYER_ID`, never an account); `bot-player.service.ts` plays its moves through `makeMove`. On only with `BOT_GAMES_ENABLED=true` and a running engine. Stats are per opponent (`human` by default); aborted and assisted games don't count.
- **Email** (#134): `services/email.service.ts` `sendEmail` through AWS SES, content from `lib/email/email-templates.ts`. With any of `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `MAIL_FROM` missing, emails are logged, not sent. Logs hold the type and user id only. Sent today: the verification code (#18) and `POST /admin/test-email`; password reset (#20) comes next.
- **Timers:** one timer per game for its earliest deadline (first move, clock, disconnect, creator away); expired deadlines are also checked lazily on every action (`endGameIfTimeIsUp`).
- **WebSocket** ([docs/websocket.md](docs/websocket.md)): one connection = one seat in one game (#86). Connect to `/ws/games/<gameId>` (Origin checked: 403; other URLs: 404) → cookie checked → game and seat checked (`4404` for both: a non-player is told the same as no such game, #188) → `authenticated` + `game_state` (full state, per player) + `opponent_presence`, with no client message → actions without a game id (`move`, `resign`, `offer_draw`/`accept_draw`/`decline_draw`; bot games: `takeback`, `request_hint`). Services emit `game-updated` and `game-removed` (`services/game-events.ts`); the WebSocket layer pushes the new state to everyone in the game (players and spectators, `presence` too, #220), and closes their connections with `4000` when the game leaves memory. One connection per user per game: opening it again takes over (`4410`). Close codes: `1001` shutdown, `1011` session check failed (reconnect), `4000` game ended, `4401` auth failed, `4404` game not found or not yours, `4409` connecting with a session a sign-in elsewhere ended (an open connection is never closed for its session, #220), `4410` game opened on another device (takeover), `4426` app too old, `4429` too many messages/connections. Limits are in `.env` (`WS_*`).

## Rules

- **Routes are closed by default** (#188): put `requirePlayer` / `requireAdmin` on the router (`gamesRouter.use`), not on each route. Routers are named `<area>Router`, controller exports `<action>Handler` (#217). A route that must be public goes on the list in `tests/integration/http/routes.test.ts`, which sends every registered route a request without a session.
- **Layers:** controllers handle HTTP only and validate input with zod (`src/validators/`); services hold the rules and never touch `req`/`res`; repositories hold SQL behind an interface with a `setXRepository` for tests.
- **Errors:** throw the classes in `src/lib/errors` (`ValidationError`, `NotFoundError`, `ConflictError`…) with a stable `UPPER_SNAKE` `code`. The error handler builds `{ error: { code, message, details?, requestId } }` and never sends internal messages. A new code goes into [docs/errors-and-logs.md](docs/errors-and-logs.md) and, if users can see it, the frontend's message map.
- **Config:** read env vars only through `src/config/env.ts`; every new variable goes in `.env.example` (with a comment) and the README table.
- **chess.js** only in `src/game/chess-rules.ts`. Clock maths in `src/game/clock.ts` is pure (`now` is passed in).
- **What browsers see:** build views explicitly (`buildGameView`, `buildPlayerView`): no user ids, emails or internal fields leak.
- **Database:** edit `src/db/schema/`, `npm run db:generate`, commit the migration. Never edit an applied migration. Names are snake_case in SQL (Drizzle `casing`).
- **TypeScript strict:** no `any`; avoid `as` where a real type works; ESM imports end in `.js`.
- **Comments and docs:** plain English, explaining _why_. Reference issues as `(GitHub issue #N)`. Update `docs/`, the README and `.env.example` in the same PR; record design choices as a new step at the end of [DECISIONS.md](DECISIONS.md) (check the last step number on `main` first: two open PRs can pick the same one).
- **Secrets:** never commit `.env`, keys or connection strings. The only committed login is the public test database's (`src/db/test_db.config.ts`), on purpose.

## Tests

- Jest with ts-jest (ESM). `tests/setup-env.ts` sets the env; `tests/setup-repositories.ts` installs the in-memory repositories (`tests/support/memory-repositories.ts`) and better-auth on its in-memory adapter (`tests/support/test-auth.ts`, `setAuth`) before every test: **tests never use a real database or network** beyond localhost sockets. The exception is `tests/db/`: the repositories and better-auth (`setAuth(createAuth(createDrizzleAuthDatabase(database.db)))`) against PGlite, a Postgres inside the test process with every migration applied (`tests/support/test-database.ts`, #119).
- HTTP: `tests/support/request.ts` (supertest with an allowed `Origin`), `tests/support/players.ts` (`createTestPlayer`: a user and a real better-auth session, no bcrypt; `cookie`, `sessionId`). WebSocket: `tests/integration/websocket/ws.test.ts` starts a real server on a random port; helpers `connect(gameId, cookie)`, `authenticatedClient`, `enterGame`, `connectToOwnGame`, `createGame`, `playingPair`.
- Time: fake timers or `jest.spyOn(Date, 'now')`; never real waits.
- Every change needs tests; a bug fix starts with a failing test. Don't remove a test without a replacement.

## Gotchas

- **The shared test database is public** (anyone can read it): fake data only, data older than 7 days is deleted nightly, logs are never saved there, contributors can't migrate it ([docs/test-database.md](docs/test-database.md)).
- Database choice: exactly one of `USE_TEST_DATABASE=true` or `DATABASE_URL`; both or neither stops the server.
- Sign-in and sign-up are limited per IP address (#5: `RATE_LIMIT_SIGN_IN`, `RATE_LIMIT_SIGN_UP`; entering a code: `RATE_LIMIT_VERIFY_EMAIL`, #18; better-auth's limiter, in memory), read from nginx's `X-Real-IP`. Locally there is no such header, so every client shares one count: a restart resets it.
- `GET /games/:id` is for the game's players only: anyone else, admins included, gets `404 GAME_NOT_FOUND` (#188). Joining a waiting game is open to anyone signed in with the link.
- A finished game whose id is already saved is stored under a new id (#89).
- Windows: `tsx watch` can outlive its terminal and keep port 3000 busy; find the PID before starting another server.

## Workflow

1. Work starts from an **issue** (labels: one kind — `Bug`, `Enhancement`, `FeatureRequest`, `TechDebt`, `Documentation` — plus `module: …`). Priority, size and severity are board fields ([project board](https://github.com/orgs/Quick-Chess/projects/3)), not labels.
2. Branch `<type>/<issue>-<short-name>` from the latest `main` (`feat/`, `fix/`, `test/`, `docs/`, `ci/`, `chore/`).
3. Open a PR whose description says `Closes #N`. Assign the issue to yourself and set its Status to **In Code Review**.
4. Add the **`READY_FOR_REVIEW`** label: nothing runs before it. Then the 10 checks run: Ready for review, Linked issue, Issue assigned to PR author, Issue status: In Code Review, Type check, Lint, Formatting, Unit tests, Production build, End-to-end (the Playwright suite in QuickChess_E2E). All 10 are required. After assigning or moving the issue, **re-run** the failed check.
5. A code reviewer approves (your own approval doesn't count; new commits dismiss approvals); the **author** squash-merges.

Full process: [CONTRIBUTING.md](CONTRIBUTING.md).

## Where to read more

| Need                                     | Read                                                         |
| ---------------------------------------- | ------------------------------------------------------------ |
| Every file and what it exports           | [docs/codebase-map.md](docs/codebase-map.md)                 |
| HTTP endpoints, cookies, the game object | [docs/api.md](docs/api.md)                                   |
| WebSocket messages, endings, close codes | [docs/websocket.md](docs/websocket.md)                       |
| Error codes and logging                  | [docs/errors-and-logs.md](docs/errors-and-logs.md)           |
| Bot levels and strength                  | [docs/bot-strength.md](docs/bot-strength.md)                 |
| Folder map, database, adding an endpoint | [docs/architecture.md](docs/architecture.md)                 |
| Production server setup                  | [docs/production-checklist.md](docs/production-checklist.md) |
| Why something is built the way it is     | [DECISIONS.md](DECISIONS.md) (numbered steps, newest last)   |
