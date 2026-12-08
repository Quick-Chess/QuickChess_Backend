# QuickChess

A real-time online chess game: two players connect from their browsers and play a timed game
against each other, with moves sent instantly over WebSockets.

This repository holds the **backend**: the game server that validates moves, runs the clocks and
keeps both players in sync. The web app is a separate project in `../QuickChess_Frontend`.

---

## Contents

1. [Status and roadmap](#1-status-and-roadmap)
2. [Repository layout](#2-repository-layout)
3. [Quick start](#3-quick-start)
4. [Folder map](#4-folder-map)
5. [npm commands](#5-npm-commands)
6. [Environment variables](#6-environment-variables)
7. [Adding an HTTP endpoint](#7-adding-an-http-endpoint)
8. [Errors and error codes](#8-errors-and-error-codes)
9. [Before going live](#9-before-going-live)

---

## 1. Status and roadmap

**Current stage: a playable game with accounts and a database.** Live games are kept in server
memory. Accounts and finished games are stored in PostgreSQL (Neon), through Drizzle (see
[Database](#database)).

A player (guest or account) creates a game, choosing White, Black or random, and shares its
8-character game ID or link. Both then play with **10 minutes per player**: making a move stops
your clock and starts your opponent's.

| Area         | What works                                                                    |
| ------------ | ----------------------------------------------------------------------------- |
| Players      | Guests (no sign-up) and accounts (sign-up, login, 7-day login token)          |
| Games        | Create, join by ID or link, cancel before anyone joins, your current games    |
| Real time    | WebSocket: moves, clocks, draw offers, resign, opponent presence, reconnects  |
| Endings      | Checkmate, time, resignation, automatic draws, agreed draw, absent players    |
| After a game | Rematch (1-minute window), saved to the database when an account played       |
| History      | Past games (filter, pages), replay with moves, win/loss/draw record           |
| Project      | Config, errors, logging, health checks, ~310 tests; decision log in DECISIONS |

The web app that uses this server is in `../QuickChess_Frontend`.

---

## 2. Repository layout

```
QuickChess/
├── QuickChess_Backend/    This project: the game server (Express 5 + TypeScript)
│   ├── README.md          This file
│   ├── DECISIONS.md       Why things are built the way they are (decision log)
│   ├── src/ tests/ drizzle/ …  see the folder map below
└── QuickChess_Frontend/   The web app (React + Vite), with its own README
```

---

## 3. Quick start

Requirements: **Node.js 22 or newer** and npm. All commands run in this folder.

```bash
npm install
cp .env.example .env      # Windows PowerShell: Copy-Item .env.example .env
# put your Neon connection string into .env as DATABASE_URL, then:
npm run db:migrate        # creates the tables (only needed once, and after new migrations)
npm run dev               # starts on http://localhost:3000 and restarts on file changes
```

The server does not start without `DATABASE_URL`, or if the database can't be reached.

### Database

PostgreSQL on Neon, used through Drizzle (`src/db/`), driver `pg` (a connection pool).

| Table   | One row per                   | Saved                                                     |
| ------- | ----------------------------- | --------------------------------------------------------- |
| `users` | account                       | at sign-up                                                |
| `games` | finished game with an account | when the game ends (account vs account, account vs guest) |
| `moves` | move of a saved game          | when the game ends, only if both players had accounts     |

Guest-vs-guest games are not saved. Games in progress live in memory only.

| Command               | What it does                                                           |
| --------------------- | ---------------------------------------------------------------------- |
| `npm run db:generate` | after changing `src/db/schema/`: writes a new SQL file in `drizzle/`   |
| `npm run db:migrate`  | runs the SQL files not yet applied (uses `DATABASE_URL_DIRECT` if set) |
| `npm run db:studio`   | a local browser for the tables                                         |

Change the tables only through schema files + migrations, never by hand in the dashboard, and
never edit a migration file that has already been applied.

Check it's running:

```bash
curl http://localhost:3000/health
# {"status":"ok","uptimeSeconds":3}
```

Never commit `.env`. It is already in `.gitignore`.

To play in the browser, run the web app (`../QuickChess_Frontend`, see its README) against
this server.

### API so far

| Method + URL             | Auth                            | Success                                                    |
| ------------------------ | ------------------------------- | ---------------------------------------------------------- |
| `GET /health`            | —                               | `200 { status: "ok", uptimeSeconds }`                      |
| `POST /guests`           | —                               | `201 { guestId, name, createdAt, token }`                  |
| `POST /auth/signup`      | —                               | `201 { user, token }`                                      |
| `POST /auth/login`       | —                               | `200 { user, token }`                                      |
| `GET /me`                | `Bearer <guest or login token>` | `200 { kind: "user", user }` or `{ kind: "guest", guest }` |
| `POST /games`            | `Bearer <guest or login token>` | `201 { ...game, yourColor }`                               |
| `GET /me/games`          | `Bearer <guest or login token>` | `200 [summary, …]` newest first, max 10                    |
| `GET /me/stats`          | `Bearer <login token>`          | `200 { played, wins, losses, draws }`                      |
| `GET /me/past-games`     | `Bearer <login token>`          | `200 { games, page, total, totalPages }`                   |
| `GET /me/past-games/:id` | `Bearer <login token>`          | `200 saved game with its moves`                            |
| `GET /games/:id`         | —                               | `200 game`                                                 |
| `POST /games/:id/join`   | `Bearer <guest or login token>` | `200 { ...game, yourColor }`                               |
| `DELETE /games/:id`      | `Bearer <the creator's token>`  | `204` — cancel before anyone joined                        |

- **`/me`** says who the token belongs to: `user` is `{ id, username, email, createdAt }`,
  `guest` is `{ guestId, name, createdAt }`. The browser calls it on page load to check a
  saved token; `401` means the token is no good (expired, or a guest from before a restart).
- **`/me/games`** lists your games in server memory that are waiting for an opponent or in
  progress. Finished games are in `/me/past-games`.
- **`/me/past-games?result=all|win|loss|draw&page=1`** lists the account's saved games, 20 per
  page, newest first (by end time). Both parameters are optional. A page past the end has no
  games. Bad values → `400 VALIDATION_ERROR`.
- **`/me/past-games/:id`** returns one saved game for the replay: players, result, clocks, final
  position and the moves (empty for a game against a guest: moves aren't saved then). Only the
  game's players can see it; anyone else gets `404 GAME_NOT_FOUND`.
- **`/me/stats`** counts the account's saved games. A guest token on this or the
  past-games routes → `403 ACCOUNT_REQUIRED` (guest games are not saved).
- **Finished games leave memory after the rematch window**: 1 minute, or as soon as either
  player has no connection to the game, whichever comes first. The players get a last
  `game_state` with `rematch.closed: true`. After that the game id gives `404 GAME_NOT_FOUND`
  on `/games/:id`; saved games are in `/me/past-games`.

- **Tokens are secret.** A token proves who you are; the browser stores it and sends it as
  `Authorization: Bearer <token>`. It must never be shown to other players.
- **Guest token:** returned once by `POST /guests`. Guests live in server memory: after a
  server restart every guest token is unknown and the client creates a new guest.
- **Login token:** returned by sign-up and login (`{ login, password }`, login = username or
  email). A signed JWT valid 7 days (`JWT_TTL`), so it survives restarts. Accounts are in the
  `users` table.
- **Games accept either token.** A player in a game is `{ playerId, name, kind }`, where
  `kind` is `"guest"` or `"user"`. Unknown or expired token → `401 INVALID_TOKEN`.

**Games**

- `POST /games` body: `{ "color": "white" | "black" | "random" }` (optional; default `random`,
  decided by the server at creation). The creator takes that seat; the other stays empty.
- A **game** looks like this:
  ```json
  {
    "gameId": "FASBwuRQ",
    "status": "waiting",
    "white": null,
    "black": { "playerId": "2ab75cb1-…", "name": "Guest-8531", "kind": "guest" },
    "timeControl": { "initialMs": 600000, "incrementMs": 0 },
    "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    "turn": "white",
    "moves": [],
    "clock": { "whiteMs": 600000, "blackMs": 600000, "running": null },
    "drawOffer": null,
    "result": null,
    "rematch": { "offeredBy": null, "declinedBy": null, "nextGameId": null, "closed": false },
    "rematchOf": null,
    "createdAt": "2026-12-05T06:16:50.156Z",
    "startedAt": null,
    "endedAt": null,
    "firstMoveMsLeft": null,
    "disconnectMsLeft": { "white": null, "black": null }
  }
  ```
  `status` is `waiting` (one seat empty), `active` (both seats taken) or `finished` (see
  `result`, and [Game endings](#game-endings)). `fen` is the board position in FEN, the standard
  one-line text format for a chess position. `clock`, `firstMoveMsLeft` and `disconnectMsLeft`
  are times left **at the moment the response was sent** (see [Clocks](#clocks)).
- **Game ids** are 8 characters without look-alikes (no `0 O o 1 I l`), e.g. `FASBwuRQ`. Share
  the id (or a link containing it) with the opponent.
- **Joining** takes the empty seat and makes the game `active`. Joining a game you are already in
  returns it unchanged (safe for retries). A game nobody joins is removed after 30 minutes.

### WebSocket

Live updates use a WebSocket on the same port: **`ws://localhost:3000/ws`**. Every message is one
JSON object with a `type`.

1. Connect, then send `{ "type": "auth", "token": "<guest or login token>" }` as the **first** message,
   within 5 seconds. (Browsers can't set an `Authorization` header on a WebSocket, and a token in
   the URL would end up in logs, so the token travels in this message.)
2. Send `{ "type": "enter_game", "gameId": "<id>" }` for a game you play in.
3. From then on the server pushes `game_state` whenever the game changes (the opponent joined, a
   move was played, a draw was offered, the game ended), and `opponent_presence` when the
   opponent connects or disconnects.
4. Play with `{ "type": "move", "gameId": "<id>", "from": "e2", "to": "e4" }`. A pawn reaching the
   last rank also needs `"promotion": "q"` (or `"r"`, `"b"`, `"n"`).

| Direction        | Message                                          | Meaning                                        |
| ---------------- | ------------------------------------------------ | ---------------------------------------------- |
| browser → server | `{ type: "auth", token }`                        | Prove who you are (first message)              |
| browser → server | `{ type: "enter_game", gameId }`                 | Receive updates for this game                  |
| browser → server | `{ type: "move", gameId, from, to, promotion? }` | Play a move                                    |
| browser → server | `{ type: "resign", gameId }`                     | Give up; the opponent wins                     |
| browser → server | `{ type: "offer_draw", gameId }`                 | Offer a draw                                   |
| browser → server | `{ type: "accept_draw", gameId }`                | Accept the opponent's offer; the game is drawn |
| browser → server | `{ type: "decline_draw", gameId }`               | Decline the opponent's offer                   |
| browser → server | `{ type: "offer_rematch", gameId }`              | After the end: offer another game              |
| browser → server | `{ type: "accept_rematch", gameId }`             | Accept: a new game starts, colors swapped      |
| browser → server | `{ type: "decline_rematch", gameId }`            | Decline the rematch                            |
| server → browser | `{ type: "authenticated", player }`              | Token accepted                                 |
| server → browser | `{ type: "game_state", game, yourColor }`        | Full current state of your game                |
| server → browser | `{ type: "opponent_presence", connected }`       | Opponent has the game open (`true`) or not     |
| server → browser | `{ type: "error", code, message }`               | A message was refused; connection stays open   |

**Moves.** The server is the only judge: it checks, in order, that the game exists, that you play
in it, that it has started, that it is your turn, and that the chess rules allow the move
([chess.js](https://github.com/jhlywa/chess.js)). If all pass, it stores the move and sends the
new `game_state` to **both** players; the browser does not update its board until then. The
`game` object carries:

- `fen`: the board position (the standard one-line text format).
- `turn`: `"white"` or `"black"`.
- `moves`: every move so far, e.g.
  `{ color: "white", from: "e2", to: "e4", san: "e4", clockMsLeft: 600000 }`. `san` is the usual
  written form (`Nf3`, `exd5`, `O-O`, `e8=Q+`); `clockMsLeft` is the mover's clock right after
  the move.
- `clock`, `firstMoveMsLeft`, `disconnectMsLeft`, `drawOffer`, `rematch` and `result`: see
  below.

#### Game endings

When a game ends, both players receive a `game_state` with `status: "finished"` and
`result: { winner, reason }`. `winner` is `"white"`, `"black"`, or `null` (a draw; `reason` says
which). Any further action gets `GAME_OVER`.

| `reason`                | `winner`       | How                                                                     |
| ----------------------- | -------------- | ----------------------------------------------------------------------- |
| `checkmate`             | the mover      | Automatic                                                               |
| `resignation`           | the other side | `resign` message                                                        |
| `timeout`               | the other side | Clock reached 0 (`null` if the other side could not possibly checkmate) |
| `stalemate`             | `null`         | Automatic: side to move has no legal move and is not in check           |
| `insufficient_material` | `null`         | Automatic: neither side can checkmate (e.g. king vs king)               |
| `threefold_repetition`  | `null`         | Automatic: same position for the third time                             |
| `fifty_move_rule`       | `null`         | Automatic: 50 moves each without a capture or pawn move                 |
| `draw_agreed`           | `null`         | One side offered, the other accepted                                    |
| `no_first_move`         | Black          | White didn't play the opening move within 60 seconds                    |
| `disconnected`          | the other side | A player had no connection to the game for 1 minute                     |

Automatic draws end the game at once; nobody has to claim them.

**Draw offers.** `offer_draw` sets `game.drawOffer` to your color and both players get the new
`game_state`. Only after the first move of the game (`DRAW_TOO_EARLY` before). The offer stays
open until the opponent sends `accept_draw` or `decline_draw`, or until **the next move by
either player**: the opponent moving declines it, your own move withdraws it. If the opponent
already offered, sending `offer_draw` yourself accepts theirs.

**Rematch.** After the end, `offer_rematch` sets `game.rematch.offeredBy`. The opponent sends
`accept_rematch` (or `offer_rematch` too) and the server creates a new game with the same players
and colors swapped, already started; `game.rematch.nextGameId` in the finished game's
`game_state` tells both browsers its id. `decline_rematch` sets `game.rematch.declinedBy`. The
window lasts 1 minute, or until either player leaves the game; then `game.rematch.closed` is
`true` and the game leaves memory.

**Absent players.** The two rules below catch a player who is **not there**; they never limit
thinking time (only the clock does: a connected player who stops moving loses when their clock
runs out). If several deadlines pass at once, the one that passed first decides.

**Opening move: 60 seconds (White only).** After the opponent joins, White has 60 seconds for
the opening move or loses (`no_first_move`). `game.firstMoveMsLeft` shows the time left (counted
down by the browser like the clocks); `null` after the opening move. Black's clock starts the
moment White moves; Black has no separate limit.

**Disconnects: 1 minute to come back.** When a player has no connection open to the game (tab
closed, network lost, or — during an active game — the page hidden: another tab, the app
minimised; the frontend closes its connection then), `game.disconnectMsLeft.<color>` counts
down from 1 minute; reconnecting clears it, otherwise they lose (`disconnected`). A closed tab
is noticed at once, a lost network when the heartbeat notices it (within 10–20 s).

**Reconnecting.** A page refresh or lost network is handled like a fresh start: connect, `auth`,
`enter_game`, and the browser receives the full current state (board, moves, clocks, offers).
**The clock keeps running while a player is away**; a player who never comes back loses on time.
The opponent receives `{ type: "opponent_presence", connected: false }` when a player's last
connection closes and `connected: true` when they are back. (A second tab of the same player
changes nothing.) On `enter_game`, the server also says whether the opponent is connected right
now.

#### Clocks

Each player has 10 minutes. **No clock runs before White's first move**; that move costs White no
time and starts Black's clock. From then on, each move stops the mover's clock and starts the
opponent's. (The opening-move rule and the disconnect rule catch absent players; see
[Game endings](#game-endings).)

- **The server holds the real time.** It does not tick: it stores each side's time left plus when
  the running clock started, and subtracts the difference when a move arrives. One timer per game
  fires the moment the side to move runs out.
- **The browser shows a ticking clock** from the snapshot in every `game_state`:
  `clock: { whiteMs, blackMs, running }` is the time left when the message was sent. The browser
  counts the `running` side down on screen (e.g. every 100 ms) and replaces its numbers with the
  server's on every update, so small drift is corrected each move. A paused or modified browser
  cannot gain time.
- **Running out of time** ends the game at once and both players receive a `game_state` with
  `status: "finished"` and `result: { winner: "black", reason: "timeout" }`. If the opponent could
  not possibly checkmate (only a king, or king + one bishop/knight against a lone king), the
  result is a draw: `winner: null`.
- A move that reaches the server after the mover's time ran out is refused with `GAME_OVER`, even
  if the timer has not fired yet.

**Errors** (as `error` messages, sent only to the connection that caused them):

| Code                      | When                                                                      |
| ------------------------- | ------------------------------------------------------------------------- |
| `INVALID_MESSAGE`         | Not JSON, unknown `type`, or bad fields (e.g. `from: "z9"`)               |
| `ALREADY_AUTHENTICATED`   | A second `auth`                                                           |
| `GAME_NOT_FOUND`          | No game with this id                                                      |
| `NOT_A_PLAYER`            | You don't play in this game                                               |
| `GAME_NOT_ACTIVE`         | Action sent before the opponent joined                                    |
| `GAME_OVER`               | Action sent after the game finished (including your own time running out) |
| `NOT_YOUR_TURN`           | Move sent on the opponent's turn                                          |
| `ILLEGAL_MOVE`            | The rules don't allow it, or a promotion piece is missing (see message)   |
| `DRAW_TOO_EARLY`          | `offer_draw` before the first move of the game                            |
| `DRAW_ALREADY_OFFERED`    | `offer_draw` while your previous offer is still open                      |
| `NO_DRAW_OFFER`           | `accept_draw` / `decline_draw` with no open offer from the opponent       |
| `GAME_NOT_FINISHED`       | A rematch action while the game is still going                            |
| `REMATCH_ALREADY_OFFERED` | `offer_rematch` while your offer is still open                            |
| `NO_REMATCH_OFFER`        | `accept_rematch` / `decline_rematch` with no open offer                   |
| `INTERNAL_ERROR`          | A bug on the server                                                       |

**Close codes** (the connection is closed; the browser sees them in its `close` event):

| Code   | Reason                                                        |
| ------ | ------------------------------------------------------------- |
| `4401` | First message was not a valid `auth`, or the token is unknown |
| `4408` | No `auth` within 5 seconds                                    |
| `1001` | Server shutting down (reconnect when it is back)              |

The server pings every connection every 10 seconds and drops connections that stop answering
(closed laptop, lost Wi-Fi). Messages over 16 KB close the connection.

**Try it in a browser:** start the server, open `http://localhost:3000/health`, press F12 →
Console, and paste:

```js
const guest = await (await fetch('/guests', { method: 'POST' })).json();
const game = await (
  await fetch('/games', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${guest.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ color: 'white' }),
  })
).json();
const ws = new WebSocket('ws://localhost:3000/ws');
ws.onmessage = (e) => console.log('←', JSON.parse(e.data));
ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'auth', token: guest.token }));
  ws.send(JSON.stringify({ type: 'enter_game', gameId: game.gameId }));
};
console.log('game id:', game.gameId);
```

Then, in a second browser tab (or a private window), join that game id with another guest
(`POST /guests`, then `POST /games/<id>/join`): the first tab logs a new `game_state` with
`status: "active"`. Then play from the first tab (it is white):

```js
ws.send(JSON.stringify({ type: 'move', gameId: game.gameId, from: 'e2', to: 'e4' }));
```

---

## 4. Folder map

A request travels **routes → controller → service**. Each layer only talks to the one below it.

```
src/
  server.ts            Starts the HTTP server: port, graceful shutdown
  app.ts               createApp(): middleware in order, routes, 404, error handler (no port)

  config/env.ts        Reads and validates every environment variable. Import `env` from here;
                       never read process.env anywhere else

  routes/
    index.ts           THE list of every top-level URL (/health, /auth, /guests, /games, /me)
    *.routes.ts        URL + method → middleware → controller, per feature
                       (me.routes.ts: the logged-in player's own games, past games and stats)

  controllers/         HTTP layer: validate input (schema.parse), call the service, send the response.
                       One file per routes file (games.routes.ts ↔ games.controller.ts, …)
  validators/          zod schemas, one file per feature + common.validators.ts (id, pagination)
  services/            Business rules. Never touches req/res
    games.service.ts   Live games (in memory): create, join, moves, clocks, endings, rematch
    game-records.service.ts  Saving finished games; past games and the win/loss record
    auth.service.ts    Sign-up, login, login tokens
    guests.service.ts  Guests (in memory)
    players.service.ts A token → the player (guest or account)
    game-events.ts     "A game changed" notifications, so services don't import the WebSocket code
  repositories/        Database access (Drizzle): users, saved games. SQL only; tests swap in
                       in-memory versions (tests/support/memory-repositories.ts)

  db/                  Database connection (pg pool + Drizzle) and the table definitions (schema/)

  game/                Chess data and helpers (no HTTP, no WebSocket)
    types.ts           Game, move and player shapes; starting position; time control
    game-id.ts         Short shareable game ids
    chess-rules.ts     Move legality and game endings — the only file that uses chess.js
    clock.ts           Clock arithmetic (time left, switching sides); pure, time passed in

  websocket/           WebSocket server at /ws (same port as HTTP)
    ws-server.ts       Connections: auth, incoming messages, heartbeat, presence, pushing updates
    protocol.ts        Every message format (zod schemas) and close codes
    game-rooms.ts      Which connections receive updates for which game

  middlewares/
    request-context.ts Gives each request an ID (reuses a safe incoming X-Request-Id)
    request-logger.ts  One log line per request (method, URL, status, duration, error code)
    require-player.ts  Protects a route: needs a valid guest OR login token (/games, /me)
    not-found.ts       Unknown route → 404
    error-handler.ts   Turns every error into the standard JSON error response

  lib/                 Building blocks with no knowledge of HTTP routes
    auth/              Password hashing (bcrypt) and login tokens (JWT)
    errors/            AppError and the HTTP error classes
    logger/            Console logger (pretty in development, JSON in production)
    request-context/   Per-request storage (request ID), available anywhere

drizzle/               SQL migrations, generated by `npm run db:generate` (never edited by hand)

tests/
  unit/                Single functions/modules
  integration/http/    The whole app, through HTTP, in memory (no port opened)
  integration/websocket/ The WebSocket server, with real connections on a random port
  support/             memory-repositories.ts: accounts and saved games kept in memory
  setup-env.ts         Test environment: no .env files, silent logs, a placeholder DATABASE_URL
  setup-repositories.ts  Installs the in-memory repositories before every test file
```

---

## 5. npm commands

Run these in this folder.

| Command                      | What it does                                                         |
| ---------------------------- | -------------------------------------------------------------------- |
| `npm run dev`                | Run from source with auto-restart (tsx)                              |
| `npm run build`              | Empty `dist/`, then compile TypeScript into it                       |
| `npm start`                  | Run the compiled app (`dist/server.js`). Run `build` first           |
| `npm run clean`              | Delete `dist/`                                                       |
| `npm test`                   | Run all tests                                                        |
| `npm run test:watch`         | Re-run tests on file changes                                         |
| `npm run test:coverage`      | All tests + HTML coverage report: open `coverage/all/index.html`     |
| `npm run test:coverage:unit` | Unit tests only + HTML coverage report: `coverage/unit/index.html`   |
| `npm run typecheck`          | Type-check without building                                          |
| `npm run lint`               | ESLint (`lint:fix` fixes what it can)                                |
| `npm run format`             | Format all files with Prettier (`format:check` only checks)          |
| `npm run check`              | typecheck + lint + format check + tests. **Run before every commit** |

---

## 6. Environment variables

All variables are listed and explained in [.env.example](.env.example). They are
validated in [src/config/env.ts](src/config/env.ts); an invalid value stops the app
at startup with a clear message. A blank value (`KEY=`) counts as "not set" and uses the default.

| Variable              | Default                                               | Notes                                                                       |
| --------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------- |
| `NODE_ENV`            | `development`                                         | `development`, `test` or `production`                                       |
| `HOST`                | `0.0.0.0`                                             |                                                                             |
| `PORT`                | `3000`                                                |                                                                             |
| `CORS_ORIGINS`        | any origin outside production; **none in production** | Comma-separated list of browser origins, or `*`                             |
| `TRUST_PROXY`         | `false`                                               | `1` behind one load balancer. See [Before going live](#9-before-going-live) |
| `DATABASE_URL`        | — (**required** to start the server)                  | Neon Postgres connection string. Contains the password: `.env` only         |
| `DATABASE_URL_DIRECT` | `DATABASE_URL`                                        | Used only by `npm run db:migrate` (Neon's direct string, no `-pooler`)      |
| `DB_POOL_MAX`         | `10`                                                  | Most database connections open at once                                      |
| `JWT_SECRET`          | a public dummy value (refused in production)          | Signs login tokens. 32+ characters                                          |
| `JWT_TTL`             | `7d`                                                  | How long a login token is valid (number + s/m/h/d)                          |
| `LOG_LEVEL`           | `debug` (dev), `warn` (test), `info` (prod)           | `trace` … `fatal`, or `silent`                                              |
| `LOG_FORMAT`          | `pretty` (dev), `json` (prod)                         |                                                                             |

**Where values come from**, highest priority first: real environment variables (set by your
hosting platform) → `.env.local` → `.env`. Tests ignore both `.env` files.

**Adding a variable:** add one line to `envSchema` in `env.ts`, document it in `.env.example`,
then use it via `import { env } from './config/env.js'`.

---

## 7. Adding an HTTP endpoint

Example: `GET /games/:id`.

1. **Validators**: `src/validators/games.validators.ts`. zod schemas for bodies and query
   strings. Reuse `idParams` and `paginationQuery` from `common.validators.ts`.
2. **Service**: `src/services/games.service.ts`. Business rules. Throw error classes from
   `lib/errors` (for example `new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' })`).
3. **Controller**: `src/controllers/games.controller.ts`:
   ```ts
   export const getGame: RequestHandler = (req, res) => {
     const { id } = idParams.parse(req.params); // invalid → 400 automatically
     res.json(gamesService.getGame(id));
   };
   ```
4. **Routes**: `src/routes/games.routes.ts`, then register it in `src/routes/index.ts`:
   `router.use('/games', gamesRoutes);`.
5. **Tests**: add tests under `tests/`, then run `npm run check`.

You don't need try/catch in controllers: Express 5 sends any thrown error (or rejected promise)
to the error handler.

---

## 8. Errors and error codes

Every error response has the same shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "path": "id", "message": "Must be a valid UUID" }],
    "requestId": "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f"
  }
}
```

- `code`: stable, for programs. Clients should branch on this, not on `message`.
- `message`: for humans. May change.
- `details`: only for validation errors. One entry per problem; `path` is the field (`moves.1` =
  second item of `moves`; `body` = the whole body is missing or not JSON).
- `requestId`: the same value as the `X-Request-Id` response header and in the server logs. Ask
  users to report it when something goes wrong.

### Throwing errors in your code

```ts
import { NotFoundError } from '../lib/errors/index.js';

throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
```

Available classes: `BadRequestError` (400), `ValidationError` (400), `UnauthorizedError` (401),
`ForbiddenError` (403), `NotFoundError` (404), `ConflictError` (409), `TooManyRequestsError` (429),
`InternalError` (500). Adding a new kind = one new class in
[http-errors.ts](src/lib/errors/http-errors.ts).

Anything else that is thrown (a bug, a failed outside API call) becomes `500 INTERNAL_ERROR`. The
real message is **never** sent to the client; it is logged with its stack trace.

### Codes used so far

| Status | Code                   | When                                                              |
| ------ | ---------------------- | ----------------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`     | Input failed a zod schema                                         |
| 400    | `INVALID_JSON`         | Body is not valid JSON                                            |
| 400    | `MALFORMED_URL`        | URL has broken encoding (e.g. `%E0`)                              |
| 401    | `MISSING_TOKEN`        | No `Authorization: Bearer <token>` header                         |
| 401    | `INVALID_TOKEN`        | Token unknown, expired or fake (or a guest from before a restart) |
| 401    | `INVALID_CREDENTIALS`  | Login: wrong username/email or password                           |
| 403    | `ACCOUNT_REQUIRED`     | Past games or record with a guest token                           |
| 403    | `NOT_A_PLAYER`         | Cancelling a game you are not in                                  |
| 404    | `ROUTE_NOT_FOUND`      | No route for this method + URL                                    |
| 404    | `GAME_NOT_FOUND`       | No game with this id (or it was removed)                          |
| 409    | `USERNAME_TAKEN`       | Sign-up: username already used                                    |
| 409    | `EMAIL_TAKEN`          | Sign-up: email already registered                                 |
| 409    | `GAME_FULL`            | Joining a game that already has two players                       |
| 409    | `GAME_NOT_WAITING`     | Cancelling a game someone has already joined                      |
| 413    | `PAYLOAD_TOO_LARGE`    | Body over 100 kb                                                  |
| 415    | `UNSUPPORTED_ENCODING` | Body is compressed in a way the server can't read                 |
| 500    | `INTERNAL_ERROR`       | A bug or an unexpected failure                                    |

WebSocket errors use the same codes where they mean the same thing (`GAME_NOT_FOUND`,
`INTERNAL_ERROR`), plus `INVALID_MESSAGE`, `ALREADY_AUTHENTICATED`, `NOT_A_PLAYER`,
`GAME_NOT_ACTIVE`, `GAME_OVER`, `NOT_YOUR_TURN`, `ILLEGAL_MOVE`, `DRAW_TOO_EARLY`,
`DRAW_ALREADY_OFFERED`, `NO_DRAW_OFFER`, `GAME_NOT_FINISHED`, `REMATCH_ALREADY_OFFERED` and
`NO_REMATCH_OFFER`. See [WebSocket](#websocket) for those and the close codes.

### Logs

- Each request produces **one** log line: method, URL, status, client IP, duration, request ID,
  and the error `code` if there was one. (IP addresses can count as personal data, e.g. under
  GDPR. Check how long you keep logs.) Successful `/health` checks are logged at `debug` level so
  they don't flood production logs.
- Bugs (500s) also get a separate `unhandled error` line with the stack trace.
- Use the logger in your own code: `logger.info('game started', { gameId })`. The request ID is
  added automatically.
- Secrets are hidden automatically: fields named `password`, `passwordHash`, `accessToken`,
  `refreshToken`, `authorization` or `params` are logged as `[redacted]`. This only works for
  top-level field names. To protect another name, add it to `SENSITIVE_KEYS` in
  [console-logger.ts](src/lib/logger/console-logger.ts).

---

## 9. Before going live

- [ ] **`TRUST_PROXY`**: if the app runs behind a load balancer or reverse proxy (most hosting
      platforms), set it to the number of proxies in front, usually `1`. If you leave it at
      `false` behind a load balancer, every request looks like it comes from the load balancer's
      IP. Don't use `true`: it lets clients fake their IP.
- [ ] **`CORS_ORIGINS`**: list your web app's origins. In production the default is "no browser
      origins allowed".
- [ ] **`NODE_ENV=production`**: JSON logs, `info` log level, strict CORS default.
- [ ] **Health checks**: point your platform's liveness check at `GET /health` and readiness
      check at `GET /health/ready`. Readiness waits at most 2.5 s for the database, so give the
      check a timeout of 3 s or more.
- [ ] **HTTPS**: terminate TLS at your load balancer / platform.
- [ ] **Restarts end live games**: games in progress are in memory, so every deploy or crash
      ends them (finished games with an account are in the database).
- [ ] **Database**: set `DATABASE_URL` (and run `npm run db:migrate` on every deploy that
      brings new migrations). Readiness (`/health/ready`) answers 503 while it is unreachable.
- [ ] **Guests stay in memory**: games leave memory (finished ones after the rematch window,
      unjoined ones after 30 minutes), but guests are never removed. Add a cleanup before
      long-running deployments.
- [ ] **`JWT_SECRET`**: set a real random secret (the app refuses to start in production
      without one).
