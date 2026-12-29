# Architecture

[← Back to the README](../README.md)

How the code is organised, the database, and how to add an endpoint.

## Folder map

A request travels **routes → controller → service**. Each layer only talks to the one below it.

```
src/
  server.ts            Starts the HTTP server: port, graceful shutdown
  app.ts               createApp(): middleware in order, routes, 404, error handler (no port)

  config/env.ts        Reads and validates every environment variable. Import `env` from here;
                       never read process.env anywhere else. Picks the database: env.databaseUrl
                       and env.databaseTarget ('test' or 'configured')

  routes/
    index.ts           THE list of every top-level URL (/health, /auth, /games, /me, /admin)
    *.routes.ts        URL + method → middleware → controller, per feature
                       (me.routes.ts: the logged-in player's own games, past games and stats)

  controllers/         HTTP layer: validate input (schema.parse), call the service, send the response.
                       One file per routes file (games.routes.ts ↔ games.controller.ts, …)
  validators/          zod schemas, one file per feature
  services/            Business rules. Never touches req/res
    logs.service.ts    Saves log entries in the `logs` table (every 2 seconds)
    game-manager.ts    Live games (in memory): GameManager, the one games map; create, join, moves, clocks, endings
    game-records.service.ts  Saving finished games; past games and the win/loss record
    players.service.ts The better-auth session cookie → the player (the one login check, for
                       HTTP and the WebSocket)
    session-events.ts  Why each session ended, and sessions replaced by a sign-in elsewhere (the 4409 on reconnect)
    default-admin.service.ts   Creates the default admin (ADMIN_* in .env) at startup (#133)
    admin-users.service.ts     The admin API's users: list, ban, unban, end sessions (#133)
    logs-dashboard.service.ts  What the admin API shows about the saved logs
    game-events.ts     "A game changed" notifications, so services don't import the WebSocket code
  repositories/        Database access (Drizzle): saved games, insights, logs.
                       SQL only. Reached through getGameRecordsRepository() etc.; tests swap in
                       in-memory versions (tests/support/memory-repositories.ts). Logs are not
                       swapped (plain functions; untested SQL)

  db/                  Database connection (pg pool + Drizzle) and the table definitions (schema/)
    test_db.config.ts  The shared test database's public connection (USE_TEST_DATABASE=true)
    test-db-cleanup.ts Deletes test data older than 7 days (only as the test role, user_dev)

  scripts/             Commands run by hand or by workflows, not by the server
    db-cleanup-test.ts npm run db:cleanup-test: the nightly test-database cleanup (no .env needed)

  game/                Chess data and helpers (no HTTP, no WebSocket)
    types.ts           Game, move and player shapes; starting position; time control
    game-id.ts         Short shareable game ids
    chess-rules.ts     Move legality and game endings — the only file that uses chess.js
    clock.ts           Clock arithmetic (time left, switching sides); pure, time passed in

  websocket/           WebSocket server at /ws/games/<id> (same port as HTTP)
    ws-server.ts       Connections: origin check, cookie auth, takeover, messages, heartbeat, presence, updates
    protocol.ts        Every message format (zod schemas) and close codes
    connections.ts     The one map of open connections (connectionsBySocket) and the lookups read from it

  middlewares/
    request-context.ts Gives each request an ID (reuses a safe incoming X-Request-Id)
    request-logger.ts  One log line per request (method, URL, status, duration, error code)
    check-origin.ts    CSRF: POST/DELETE must come from an allowed origin (403 FORBIDDEN_ORIGIN)
    require-player.ts  Protects a route: needs a logged-in user's session cookie (/games, /me)
    require-admin.ts   Protects /admin: needs the session of a user with role 'admin' (read
                       from the database every time: 401 ADMIN_LOGIN_REQUIRED, 403 NOT_AN_ADMIN)
    not-found.ts       Unknown route → 404
    error-handler.ts   Turns every error into the standard JSON error response

  auth/
    auth.ts            better-auth (GitHub epic #138), served at /api/auth: its single instance and
                       settings. Every session is its own since #131; admins and bans through its
                       admin plugin since #133 (its HTTP routes off)
    log-context.ts     Lays out better-auth's log arguments so the logger can redact them

  lib/                 Building blocks with no knowledge of HTTP routes
    auth/              Password hashing (bcrypt), which origins may use cookies (CORS, CSRF and
                       WebSocket checks), the app's version
    errors/            AppError and the HTTP error classes
    logger/            Console logger (one JSON line per entry)
    request-context/   Per-request storage (request ID), available anywhere

drizzle/               SQL migrations, generated by `npm run db:generate` (never edited by hand)

Dockerfile             The app image and the migrate image (GitHub issue #236), see Docker below
compose.yaml           How their containers run: .env, port, Stockfish path, stop time
.dockerignore          The only files an image build can read (an allowlist)

tests/
  unit/                Single functions/modules
  integration/http/    The whole app, through HTTP, in memory (no port opened)
  integration/websocket/ The WebSocket server, with real connections on a random port
  support/             memory-repositories.ts: saved games and insights kept in memory;
                       test-auth.ts: better-auth on its in-memory adapter;
                       players.ts: a signed-in test player and its session cookie
  setup-env.ts         Test environment: a test value for every variable (.env can't change
                       them), silent logs, a DATABASE_URL that reaches nothing and
                       USE_TEST_DATABASE=false (so a developer's .env can't add it)
  setup-repositories.ts  Installs the in-memory repositories before every test file
```

## Database

PostgreSQL on Neon, used through Drizzle (`src/db/`), driver `pg` (a connection pool).

The app uses exactly one database, chosen in `.env` and resolved in `config/env.ts`:

| `.env`                   | Database                                                  | Connection pool                  | Logs saved in `logs` |
| ------------------------ | --------------------------------------------------------- | -------------------------------- | -------------------- |
| `DATABASE_URL=…`         | that one: production on EC2, or a contributor's own       | up to 10, closed after 30 s idle | yes                  |
| `USE_TEST_DATABASE=true` | the shared test database (`db/test_db.config.ts`), public | up to 3, closed after 10 s idle  | **never**            |

The test database is a separate Neon project. Its login, `user_dev`, can only read and write rows
(no `TRUNCATE`, `DROP`, `ALTER` or `CREATE`), so its connection string can be public. Data older
than 7 days is deleted every night, and new migrations are applied to it after a merge to
`main` (see [test-database.md](test-database.md)). No server code outside `config/env.ts` reads
`DATABASE_URL`, `USE_TEST_DATABASE` or the test config. Two places read them on their own:
`drizzle.config.ts` (migrations) and the cleanup script, which uses only the test config.

| Table           | One row per          | Saved                                                                         |
| --------------- | -------------------- | ----------------------------------------------------------------------------- |
| `users`         | account              | at sign-up; `role` (`admin`/`user`) and bans from #133                        |
| `games`         | finished game        | when the game ends; `visibility` public or private, from the live game (#202) |
| `moves`         | move of a saved game | when the game ends                                                            |
| `logs`          | log entry            | every 2 seconds (time in `logged_at`, rest JSON); never on the test database  |
| `accounts`      | way to sign in       | better-auth (#130): a `credential` row (bcrypt hash) per password user        |
| `sessions`      | signed-in device     | at sign-up or sign-in; renewed by use; deleted at sign-out (#131)             |
| `verifications` | one-time code/link   | better-auth: email verification, password reset (from #18, #20)               |

Games in progress live in memory only.

**Bot games** (columns from #153, used from #60) are saved in `games` too: `bot_color` says which side the computer played,
its side has no user id and keeps the display name ("Vera · Level 5"; "Stockfish · Level 5" before #141), and `bot_level`,
`bot_elo`, `bot_movetime_ms` and `engine_version` record how it played. `takeback_count`,
`hints_used`, `hint_plies` and `assisted` are for takebacks and hints (#94, #142).
`bot_character_id` is the named opponent (#141: a level's character, or `custom`; null for games before it). Two check constraints keep them honest:
a game without `bot_color` has no bot details, and the bot's seat never has an account. Games
saved before the migration read as games between two people.

**Adding columns to a table the code reads breaks End-to-end until the migration is on `main`**
(#153). Drizzle's queries list every column in the schema, and the End-to-end check runs against
the shared test database, which is migrated only after a merge. Ship such a migration (it must
only add) in its own pull request; it needs an admin bypass of the End-to-end check, then the
code that uses the columns follows normally. QuickChess_E2E#15 (a fresh database per run) removes
the need.

| Command               | What it does                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `npm run db:generate` | after changing `src/db/schema/`: writes a new SQL file in `drizzle/`                                                               |
| `npm run db:migrate`  | runs the SQL files not yet applied (uses `DATABASE_URL_DIRECT` if set); needs the owner, so it refuses on the shared test database |
| `npm run db:studio`   | a local browser for the tables                                                                                                     |

The files in `drizzle/` are only ever written by drizzle-kit, never by hand. When existing rows
must be changed for a migration to apply, a temporary script in `src/scripts/` does it through
the app's own database code, and is deleted once it has run.

Change the tables only through schema files + migrations, never by hand in the dashboard, and
never edit a migration file that has already been applied.

## Docker

The backend can run in a container (GitHub issue #236; how to use it: [README](../README.md#run-with-docker-optional)). Production still runs under pm2.

One `Dockerfile`, two images:

```
deps       all packages          → build    compiles src/ to dist/
                                 → migrate  image: runs npm run db:migrate, then exits
prod-deps  production packages  ┐
stockfish  the chess engine     ├→ runtime  image: the server
build      dist/                ┘
```

- **The server image** holds `dist/`, the production packages, `package.json` and Stockfish at `/usr/local/bin/stockfish`: no source, tests or dev tools. It runs as the user `node`, which can't change those files.
- **Exactly one server container per environment:** live games are in its memory (#4). Stopping or replacing it ends them, like any restart.
- **Settings** come from `.env` when the container is created. `compose.yaml` overrides only `STOCKFISH_PATH`.
- **Health:** Docker calls `/health/ready` every 30 seconds and shows `healthy` or `unhealthy`. It doesn't restart an unhealthy container.
- **Stopping:** `node` is the container's main process, so it gets the stop signal and shuts down as usual (10 s at most; Docker waits 15 s).
- **A new file the build needs** must be added to `.dockerignore`; until then the build fails with "not found".
- **The images are not published:** they contain Stockfish ([THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)).

## Adding an HTTP endpoint

Example: `GET /games/:id`.

1. **Validators**: `src/validators/games.validators.ts`. zod schemas for bodies, URL
   parameters and query strings (here `gameIdSchema`).
2. **Service**: `src/services/game-manager.ts` (`gameManager`). Business rules. Throw error classes from
   `lib/errors` (for example `new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' })`).
3. **Controller**: `src/controllers/games.controller.ts`:
   ```ts
   export const getLiveGameHandler: RequestHandler = (req, res) => {
     const { id: gameId } = gameIdSchema.parse(req.params); // invalid → 400 automatically
     res.json(getGameView(gameManager.getGame(gameId)));
   };
   ```
4. **Routes**: `src/routes/games.routes.ts`, then register it in `src/routes/index.ts`:
   `apiRouter.use('/games', gamesRouter);`. Name the router `<area>Router` and each handler `<action>Handler`.
5. **Tests**: add tests under `tests/`, then run `npm run check`.

You don't need try/catch in controllers: Express 5 sends any thrown error (or rejected promise)
to the error handler.
