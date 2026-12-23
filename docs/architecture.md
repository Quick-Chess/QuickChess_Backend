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
    games.service.ts   Live games (in memory): create, join, moves, clocks, endings, rematch
    game-records.service.ts  Saving finished games; past games and the win/loss record
    players.service.ts The better-auth session cookie → the player (the one login check, for
                       HTTP and the WebSocket)
    session-events.ts  "A session ended" notifications (sign-out), so the WebSocket closes it
    admin-auth.service.ts      Admin login, and checking the admin cookie
    logs-dashboard.service.ts  What the admin dashboard shows about the saved logs
    game-events.ts     "A game changed" notifications, so services don't import the WebSocket code
  repositories/        Database access (Drizzle): saved games, admin users, insights, logs.
                       SQL only. Reached through getGameRecordsRepository() etc.; tests swap in
                       in-memory versions (tests/support/memory-repositories.ts). Logs are not
                       swapped (plain functions; untested SQL)

  db/                  Database connection (pg pool + Drizzle) and the table definitions (schema/)
    test_db.config.ts  The shared test database's public connection (USE_TEST_DATABASE=true)
    test-db-cleanup.ts Deletes test data older than 7 days (only as the test role, user_dev)

  scripts/             Commands run by hand or by workflows, not by the server
    create-admin.ts    npm run admin:create
    db-cleanup-test.ts npm run db:cleanup-test: the nightly test-database cleanup (no .env needed)
    delete-pre-better-auth-data.ts  npm run db:delete-pre-better-auth-data: one-off on production
                       after #131 (accounts from before better-auth and their games; removed in #161)

  game/                Chess data and helpers (no HTTP, no WebSocket)
    types.ts           Game, move and player shapes; starting position; time control
    game-id.ts         Short shareable game ids
    chess-rules.ts     Move legality and game endings — the only file that uses chess.js
    clock.ts           Clock arithmetic (time left, switching sides); pure, time passed in

  websocket/           WebSocket server at /ws/games/<id> (same port as HTTP)
    ws-server.ts       Connections: origin check, cookie auth, messages, heartbeat, presence, updates
    protocol.ts        Every message format (zod schemas) and close codes
    game-rooms.ts      Which connections receive updates for which game

  middlewares/
    request-context.ts Gives each request an ID (reuses a safe incoming X-Request-Id)
    request-logger.ts  One log line per request (method, URL, status, duration, error code)
    check-origin.ts    CSRF: POST/DELETE must come from an allowed origin (403 FORBIDDEN_ORIGIN)
    require-player.ts  Protects a route: needs a logged-in user's session cookie (/games, /me)
    require-admin.ts   Protects /admin: needs the cookie of a logged-in admin
    not-found.ts       Unknown route → 404
    error-handler.ts   Turns every error into the standard JSON error response

  auth/
    auth.ts            better-auth (GitHub epic #138), served at /api/auth: its single instance and
                       settings. Every player session is its own since #131
    log-context.ts     Lays out better-auth's log arguments so the logger can redact them

  lib/                 Building blocks with no knowledge of HTTP routes
    auth/              Password hashing (bcrypt), the admin token (JWT) and cookie, which origins
                       may use cookies (CORS, CSRF and WebSocket checks), the app's version
    errors/            AppError and the HTTP error classes
    logger/            Console logger (one JSON line per entry)
    request-context/   Per-request storage (request ID), available anywhere

public/admin/          The admin dashboard page (plain HTML, CSS and JavaScript; no build step)

drizzle/               SQL migrations, generated by `npm run db:generate` (never edited by hand)

tests/
  unit/                Single functions/modules
  integration/http/    The whole app, through HTTP, in memory (no port opened)
  integration/websocket/ The WebSocket server, with real connections on a random port
  support/             memory-repositories.ts: admins, saved games and insights kept in memory;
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

| Table            | One row per          | Saved                                                                        |
| ---------------- | -------------------- | ---------------------------------------------------------------------------- |
| `users`          | account              | at sign-up                                                                   |
| `games`          | finished game        | when the game ends                                                           |
| `moves`          | move of a saved game | when the game ends                                                           |
| `refresh_tokens` | (unused since #131)  | nothing; the table is dropped in #137                                        |
| `logs`           | log entry            | every 2 seconds (time in `logged_at`, rest JSON); never on the test database |
| `admin_users`    | admin account        | with `npm run admin:create`                                                  |
| `accounts`       | way to sign in       | better-auth (#130): a `credential` row (bcrypt hash) per password user       |
| `sessions`       | signed-in device     | at sign-up or sign-in; renewed by use; deleted at sign-out (#131)            |
| `verifications`  | one-time code/link   | better-auth: email verification, password reset (from #18, #20)              |

Games in progress live in memory only.

**Bot games** (columns from #153, used from #60) are saved in `games` too: `bot_color` says which side the computer played,
its side has no user id and keeps the display name ("Stockfish · Level 5"), and `bot_level`,
`bot_elo`, `bot_movetime_ms` and `engine_version` record how it played. `takeback_count`,
`hints_used`, `hint_plies` and `assisted` are for takebacks and hints (#94, #142).
`bot_character_id` is for the named opponents (#141). Two check constraints keep them honest:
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

## Adding an HTTP endpoint

Example: `GET /games/:id`.

1. **Validators**: `src/validators/games.validators.ts`. zod schemas for bodies, URL
   parameters and query strings (here `gameIdSchema`).
2. **Service**: `src/services/games.service.ts`. Business rules. Throw error classes from
   `lib/errors` (for example `new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' })`).
3. **Controller**: `src/controllers/games.controller.ts`:
   ```ts
   export const getGame: RequestHandler = (req, res) => {
     const { id: gameId } = gameIdSchema.parse(req.params); // invalid → 400 automatically
     res.json(gamesService.getGameView(gamesService.getGame(gameId)));
   };
   ```
4. **Routes**: `src/routes/games.routes.ts`, then register it in `src/routes/index.ts`:
   `router.use('/games', gamesRoutes);`.
5. **Tests**: add tests under `tests/`, then run `npm run check`.

You don't need try/catch in controllers: Express 5 sends any thrown error (or rejected promise)
to the error handler.
