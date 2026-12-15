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

A logged-in player creates a game, choosing White, Black or random, and shares its
8-character game ID or link. Both then play with **10 minutes per player**: making a move stops
your clock and starts your opponent's.

| Area         | What works                                                                   |
| ------------ | ---------------------------------------------------------------------------- |
| Players      | Accounts (sign-up, login; stays in while used)                               |
| Games        | Create, join by ID or link, cancel before anyone joins, your current games   |
| Real time    | WebSocket: moves, clocks, draw offers, resign, opponent presence, reconnects |
| Endings      | Checkmate, time, resignation, automatic draws, agreed draw, absent players   |
| After a game | Rematch (1-minute window), saved to the database with its moves              |
| History      | Past games (filter, pages), replay with moves, win/loss/draw record          |
| Project      | Config, errors, logging, health checks, 310 tests; decision log in DECISIONS |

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
# put the TEST database string (shared by the project owner) into .env as DATABASE_URL,
# keep APP_ENV=development, then:
npm run db:migrate        # only if the owner asks: applies new migrations to the test database
npm run dev               # starts on http://localhost:3000 and restarts on file changes
```

The server does not start without `DATABASE_URL`, if the database can't be reached, or, with
`APP_ENV=development`, on any database other than the shared **test** database (see
[Test and production databases](#test-and-production-databases)).

**The test database is shared and its usage is billed.** Stop `npm run dev` when you're done,
don't run load tests or scripts in a loop against it, and expect data older than 7 days to be
deleted every night (including test accounts).

**Connections to the database time out?** On some home networks the IPv4 route to AWS is
broken while IPv6 works. Make Node try IPv6 first, in the same terminal, before `npm run dev`
or any `db:*` / `admin:create` command (a local setting only; production on EC2 doesn't need it):

```powershell
$env:NODE_OPTIONS = "--dns-result-order=ipv6first"   # bash: export NODE_OPTIONS=--dns-result-order=ipv6first
```

### Admin dashboard

`/admin` (locally http://localhost:3000/admin) shows what is happening right now (from server
memory: live games out of `MAX_LIVE_GAMES`, games being played and waiting, players with a game open, games started and
finished since the server started; `GET /admin/live`) and the saved logs. It has its own
accounts (table `admin_users`), separate from the players'. To create one:

```bash
ADMIN_PASSWORD='…' npm run admin:create -- <username> <email>
# PowerShell: $env:ADMIN_PASSWORD = '…'; npm run admin:create -- <username> <email>
```

On the server (built, without dev dependencies such as `tsx`), the same script from `dist/`:
`ADMIN_PASSWORD='…' node dist/scripts/create-admin.js <username> <email>`.

### Database

PostgreSQL on Neon, used through Drizzle (`src/db/`), driver `pg` (a connection pool).

| Table            | One row per          | Saved                                             |
| ---------------- | -------------------- | ------------------------------------------------- |
| `users`          | account              | at sign-up                                        |
| `games`          | finished game        | when the game ends                                |
| `moves`          | move of a saved game | when the game ends                                |
| `refresh_tokens` | login on one device  | at login; renewed while in use; deleted at logout |
| `logs`           | log entry            | production: every 2 s (`logged_at` + JSON)        |
| `admin_users`    | admin account        | with `npm run admin:create`                       |

Games in progress live in memory only.

| Command               | What it does                                                           |
| --------------------- | ---------------------------------------------------------------------- |
| `npm run db:generate` | after changing `src/db/schema/`: writes a new SQL file in `drizzle/`   |
| `npm run db:migrate`  | runs the SQL files not yet applied (uses `DATABASE_URL_DIRECT` if set) |
| `npm run db:studio`   | a local browser for the tables                                         |

The files in `drizzle/` are only ever written by drizzle-kit, never by hand. When existing rows
must be changed for a migration to apply, a temporary script in `src/scripts/` does it through
the app's own database code, and is deleted once it has run.

Change the tables only through schema files + migrations, never by hand in the dashboard, and
never edit a migration file that has already been applied.

### Test and production databases

Two Neon databases: **production** (EC2 only) and **test** (shared with developers). Each is
tagged once by the owner, in Neon's **SQL Editor** (`neondb` = the database name at the end of
the connection string):

```sql
-- on the TEST database
ALTER DATABASE neondb SET quickchess.environment = 'test';
-- on the PRODUCTION database
ALTER DATABASE neondb SET quickchess.environment = 'production';
-- check (from a new connection):
SELECT current_setting('quickchess.environment', true);
```

The tag applies to new connections; if a server still reports the old one, restart the compute
(Neon → Branches → the branch → Computes → Restart).

| Who                                     | Database accepted                                   |
| --------------------------------------- | --------------------------------------------------- |
| `APP_ENV=development` (your computer)   | only the one tagged `test`                          |
| `APP_ENV=production` (EC2)              | any except the one tagged `test`                    |
| `npm run db:cleanup-test` (cron on EC2) | only `TEST_DATABASE_URL`, and only if tagged `test` |

#### Keeping the test database's usage (CU-hours) low

Developers hold the test connection string, so only Neon itself can set a hard limit. In the
Neon console, on the test database's project/branch:

1. **Computes → Edit**: set the autoscaling range to **0.25 → 0.25 CU** (the smallest size; a
   busy developer can't make it bigger).
2. **Scale to zero**: on, after **5 minutes** idle (the shortest; on the Free plan it is always on).
3. Share the **pooled** connection string (host with `-pooler`) with developers.
4. Watch **Monitoring** / **Usage** for unexpected activity; if someone hammers it, reset the
   test database password (Roles → Reset password) and share the new string.

The app helps too: with `APP_ENV=development` logs stay in the console (no database writes every
2 s), and the pool keeps at most 3 connections, each closed after 10 s unused.

#### Test database cleanup (daily, on EC2)

`npm run db:cleanup-test` deletes from the **test** database, in one transaction: games that
ended more than 7 days ago (with their moves), users created more than 7 days ago (with their
logins), expired logins and log entries older than 7 days. Admin users are kept. It refuses to run
(and deletes nothing) unless `TEST_DATABASE_URL` is set, differs from `DATABASE_URL`, and the
database is tagged `test`.

On EC2, in the backend folder's `.env`: `DATABASE_URL` = production (as before),
`TEST_DATABASE_URL` = test. Then add a cron job for midnight IST:

```bash
timedatectl | grep "Time zone"     # EC2 is usually UTC: midnight IST = 18:30 UTC
which node                         # cron has a minimal PATH: use this full path below
mkdir -p ~/logs
crontab -e                         # add this line (paths for your machine):
30 18 * * * cd /home/ubuntu/QuickChess_Backend && /usr/bin/node dist/scripts/db-cleanup-test.js >> /home/ubuntu/logs/db-cleanup.log 2>&1
```

If the machine's time zone is already Asia/Kolkata, use `0 0 * * *` instead. The script runs the
compiled code, so it is up to date after each deploy's `npm run build`. Run it once by hand
(`npm run db:cleanup-test`) to check it, then read `~/logs/db-cleanup.log`: each night adds one
`test database cleaned` line with the number of rows deleted per table. (Amazon Linux 2023 has
no cron by default: `sudo dnf install -y cronie && sudo systemctl enable --now crond`.)

Check it's running:

```bash
curl http://localhost:3000/health
# {"status":"ok","uptimeSeconds":3}
```

Never commit `.env`. It is already in `.gitignore`.

To play in the browser, run the web app (`../QuickChess_Frontend`, see its README) against
this server.

### API so far

| Method + URL             | Session cookie     | Success                                            |
| ------------------------ | ------------------ | -------------------------------------------------- |
| `GET /health`            | —                  | `200 { status: "ok", uptimeSeconds }`              |
| `POST /auth/signup`      | — (sets it)        | `201 { user }`                                     |
| `POST /auth/login`       | — (sets it)        | `200 { user }`                                     |
| `POST /auth/refresh`     | a user (renews it) | `204`                                              |
| `POST /auth/logout`      | — (removes it)     | `204`                                              |
| `GET /me`                | a user             | `200 { user }`                                     |
| `POST /games`            | a user             | `201 { ...game, yourColor }`                       |
| `GET /me/games`          | a user             | `200 [summary, …]` newest first, max 10            |
| `GET /me/stats`          | a user             | `200 { played, wins, losses, draws }`              |
| `GET /me/past-games`     | a user             | `200 { games, page, pageSize, total, totalPages }` |
| `GET /me/past-games/:id` | a user             | `200 saved game with its moves`                    |
| `GET /games/:id`         | —                  | `200 game`                                         |
| `POST /games/:id/join`   | a user             | `200 { ...game, yourColor }`                       |
| `DELETE /games/:id`      | the game's creator | `204` — cancel before anyone joined                |

- **`/me`** says who the session cookie belongs to: `user` is
  `{ username, email, createdAt }`. The browser calls it on page load; `401` means no cookie,
  or one that is no good.
- **`/me/games`** lists your games in server memory that are waiting for an opponent or in
  progress. Finished games are in `/me/past-games`.
- **`/me/past-games?result=all|win|loss|draw&page=1`** lists the account's saved games, 20 per
  page, newest first (by end time). Both parameters are optional. A page past the end has no
  games. Bad values → `400 VALIDATION_ERROR`.
- **`/me/past-games/:id`** returns one saved game for the replay: players, result, clocks, final
  position and the moves. Only the
  game's players can see it; anyone else gets `404 GAME_NOT_FOUND`.
- **`/me/stats`** counts the account's saved games.
- **Finished games leave memory after the rematch window**: 1 minute, or as soon as either
  player has no connection to the game, or a rematch starts, whichever comes first. The players get a last
  `game_state` with `rematch.closed: true`. After that the game id gives `404 GAME_NOT_FOUND`
  on `/games/:id`; saved games are in `/me/past-games`.

**Sessions (who is calling)**

- **The tokens are in httpOnly cookies**, set by sign-up and login, removed by
  `POST /auth/logout`: `qc_access` and `qc_refresh`. Page JavaScript can't read them, so an
  XSS bug can't steal them; the browser sends them with every request (HTTP and the WebSocket
  connection request). They are never in a response body. Attributes: `HttpOnly; SameSite=Lax; Path=/; Secure` (browsers accept
  `Secure` on `http://localhost` too).
- **One player per browser**, as all tabs share the cookies: a browser is one user at a time.
  To play yourself, use two browsers or a private window.
- **Passwords:** 8 characters to 72 bytes (bcrypt uses only the first 72 bytes: 72 letters,
  digits or symbols, fewer for other alphabets).
- **Login:** `{ login, password }`, login = username or email. It gives
  two signed JWTs:
  - **Access token**, 15 minutes (`ACCESS_TOKEN_TTL`): user id and username. Requests are
    checked with it alone, no database call.
  - **Refresh token**, 7 days (`REFRESH_TOKEN_TTL`): valid only with its row in the
    `refresh_tokens` table (one row per device).
- **Renewal:** a request with an expired access token gets `401 TOKEN_EXPIRED` (the WebSocket
  closes with `4409`). The page then calls `POST /auth/refresh`, which sets two new cookies and
  starts the 7 days again, and repeats the request. So only 7 days without using the app logs a
  user out. A refresh token works once: each renewal replaces it.
- **Logout** deletes that device's row; other devices stay logged in.
- **Players in a game** are `{ name }` (the username). Account ids are never sent to browsers:
  the server tells a page which side it plays with `yourColor`.
- **Errors:** no cookie → `401 MISSING_TOKEN`; access token expired (refresh token present) →
  `401 TOKEN_EXPIRED`; anything else no good → `401 INVALID_TOKEN`.
- **Calls from another domain** (frontend at `chess.example.com`, API at
  `chess-api.example.com`): list the frontend in `CORS_ORIGINS`; the browser must call with
  `credentials: 'include'`. `*` is not accepted.
- **CSRF protection:** requests that change something (`POST`, `DELETE`) and every WebSocket
  connection must come from the backend's own origin or one in `CORS_ORIGINS`. Otherwise
  `403 FORBIDDEN_ORIGIN` (the WebSocket: refused with HTTP 403), also without an `Origin`
  header: browsers always send one there. Reading (`GET`) needs no `Origin`.

**Games**

- `POST /games` body: `{ "color": "white" | "black" | "random" }` (optional; default `random`,
  decided by the server at creation). The creator takes that seat; the other stays empty.
- **Live game limit:** the server holds at most `MAX_LIVE_GAMES` games at once (from `.env`):
  waiting, being played, and finished ones still in their rematch window, which keeps the slot
  for a rematch. At the limit, `POST /games` answers `503 TOO_MANY_LIVE_GAMES` ("Too many live
  games are being played. Wait for some time to start a new game."). Joining a waiting game and
  accepting a rematch still work. A slot is free again once a game leaves memory.
- A **game** looks like this:
  ```json
  {
    "gameId": "FASBwuRQ",
    "status": "waiting",
    "white": null,
    "black": { "name": "alice" },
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
  returns it unchanged (safe for retries).
- **A waiting game is removed** when its creator has had no connection to it for 1 minute (tab
  closed, page left; counted from creation until their page connects). Its link then gives
  `404 GAME_NOT_FOUND`. A cleanup every 4 hours also removes any game still waiting after 4 hours.

### WebSocket

Live updates use a WebSocket on the same port: **`ws://localhost:3000/ws`**. Every message is one
JSON object with a `type`.

1. Connect. The browser sends the session cookie with the connection request; the server
   answers `{ "type": "authenticated", "player" }`, or closes with `4401` (no cookie, or a bad
   one) or `4409` (access token expired: renew, then connect again). Wait for `authenticated`
   before sending anything.
2. Send `{ "type": "enter_game", "gameId": "<id>" }` for a game you play in.
3. From then on the server pushes `game_state` whenever the game changes (the opponent joined, a
   move was played, a draw was offered, the game ended), and `opponent_presence` when the
   opponent connects or disconnects.
4. Play with `{ "type": "move", "gameId": "<id>", "from": "e2", "to": "e4" }`. A pawn reaching the
   last rank also needs `"promotion": "q"` (or `"r"`, `"b"`, `"n"`).

| Direction        | Message                                          | Meaning                                        |
| ---------------- | ------------------------------------------------ | ---------------------------------------------- |
| browser → server | `{ type: "enter_game", gameId }`                 | Receive updates for this game                  |
| browser → server | `{ type: "move", gameId, from, to, promotion? }` | Play a move                                    |
| browser → server | `{ type: "resign", gameId }`                     | Give up; the opponent wins                     |
| browser → server | `{ type: "offer_draw", gameId }`                 | Offer a draw                                   |
| browser → server | `{ type: "accept_draw", gameId }`                | Accept the opponent's offer; the game is drawn |
| browser → server | `{ type: "decline_draw", gameId }`               | Decline the opponent's offer                   |
| browser → server | `{ type: "offer_rematch", gameId }`              | After the end: offer another game              |
| browser → server | `{ type: "accept_rematch", gameId }`             | Accept: a new game starts, colors swapped      |
| browser → server | `{ type: "decline_rematch", gameId }`            | Decline the rematch                            |
| server → browser | `{ type: "authenticated", player }`              | Session cookie accepted                        |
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
and colors swapped, already started; `game.rematch.nextGameId` in the finished game's last
`game_state` (with `closed: true`) tells both browsers its id, and the finished game leaves memory
at once (a late second `offer_rematch`/`accept_rematch` gets `GAME_NOT_FOUND`).
`decline_rematch` sets `game.rematch.declinedBy`. Without a rematch, the window lasts 1 minute,
or until either player leaves the game; then `game.rematch.closed` is `true` and the game leaves
memory.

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

**Reconnecting.** A page refresh or lost network is handled like a fresh start: connect, wait
for `authenticated`, send `enter_game`, and the browser receives the full current state (board, moves, clocks, offers).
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
| `NOT_AUTHENTICATED`       | A message sent before `authenticated` arrived                             |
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

| Code   | Reason                                                    |
| ------ | --------------------------------------------------------- |
| `4401` | No session cookie, or its token is unknown or expired     |
| `4409` | Access token expired: `POST /auth/refresh`, connect again |
| `1001` | Server shutting down (reconnect when it is back)          |

A connection request from a page whose origin isn't allowed is refused with HTTP `403` (no
connection is opened; see CSRF protection above).

The server pings every connection every 10 seconds and drops connections that stop answering
(closed laptop, lost Wi-Fi). Messages over 16 KB close the connection.

**Try it in a browser:** start the server, open `http://localhost:3000/health`, press F12 →
Console, and paste (with an account you signed up):

```js
await fetch('/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ login: 'alice', password: '…' }),
}); // sets the session cookies
const game = await (
  await fetch('/games', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ color: 'white' }),
  })
).json();
const ws = new WebSocket('ws://localhost:3000/ws'); // the cookie goes with it
ws.onmessage = (e) => {
  const message = JSON.parse(e.data);
  console.log('←', message);
  if (message.type === 'authenticated') {
    ws.send(JSON.stringify({ type: 'enter_game', gameId: game.gameId }));
  }
};
console.log('game id:', game.gameId);
```

Then, in a **private window or another browser** (the cookie is shared by all tabs of one
browser), join that game id with another account (`POST /auth/login`, then `POST /games/<id>/join`):
the first window logs a new `game_state` with `status: "active"`. Then play from the first
window (it is white):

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
    auth.service.ts    Sign-up, login, logout
    refresh-tokens.service.ts  Logins: start, renew, end (one row per device)
    players.service.ts The session tokens → the player, or why there is none (the one login
                       check, for HTTP and the WebSocket)
    admin-auth.service.ts      Admin login, and checking the admin cookie
    logs-dashboard.service.ts  What the admin dashboard shows about the saved logs
    game-events.ts     "A game changed" notifications, so services don't import the WebSocket code
  repositories/        Database access (Drizzle): users, refresh tokens, saved games, admin users,
                       logs. SQL only. Reached through getUsersRepository() etc.; tests swap in
                       in-memory versions (tests/support/memory-repositories.ts). Logs are not
                       swapped (plain functions; untested SQL)

  db/                  Database connection (pg pool + Drizzle) and the table definitions (schema/);
                       environment.ts: which database (test / production) each APP_ENV accepts
  scripts/             Commands run by hand or cron: create-admin.ts, db-cleanup-test.ts

  game/                Chess data and helpers (no HTTP, no WebSocket)
    types.ts           Game, move and player shapes; starting position; time control
    game-id.ts         Short shareable game ids
    chess-rules.ts     Move legality and game endings — the only file that uses chess.js
    clock.ts           Clock arithmetic (time left, switching sides); pure, time passed in

  websocket/           WebSocket server at /ws (same port as HTTP)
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

  lib/                 Building blocks with no knowledge of HTTP routes
    auth/              Password hashing (bcrypt), access/refresh tokens (JWT), session cookies,
                       which origins may use them (CORS, CSRF and WebSocket checks)
    errors/            AppError and the HTTP error classes
    logger/            Console logger (one JSON line per entry)
    request-context/   Per-request storage (request ID), available anywhere

public/admin/          The admin dashboard page (plain HTML, CSS and JavaScript; no build step)

drizzle/               SQL migrations, generated by `npm run db:generate` (never edited by hand)

tests/
  unit/                Single functions/modules
  integration/http/    The whole app, through HTTP, in memory (no port opened)
  integration/websocket/ The WebSocket server, with real connections on a random port
  support/             memory-repositories.ts: accounts, admins, logins and saved games kept in memory;
                       players.ts: a logged-in test player and its session cookie
  setup-env.ts         Test environment: a test value for every variable (.env can't change
                       them), silent logs, a DATABASE_URL that reaches nothing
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
| `npm run db:cleanup-test`    | Delete test data older than 7 days (EC2 cron; run `build` first)     |

---

## 6. Environment variables

All variables are listed and explained in [.env.example](.env.example). They are
validated in [src/config/env.ts](src/config/env.ts). **Every variable is required; the code has
no defaults**: a missing, blank (`KEY=`) or invalid one stops the app at startup, naming it. The
code behaves the same everywhere; your computer and the server differ only in their `.env`.

| Variable            | Local                   | Production (EC2)                     | Notes                                                     |
| ------------------- | ----------------------- | ------------------------------------ | --------------------------------------------------------- |
| `APP_ENV`           | `development`           | `production`                         | Which database is accepted, logs saved, pool size         |
| `PORT`              | `3000`                  | `3000`                               | On EC2: keep it closed in the security group (nginx only) |
| `MAX_LIVE_GAMES`    | e.g. `5`                | what the machine handles             | Games in memory at once; at the limit creating one → 503  |
| `CORS_ORIGINS`      | `http://localhost:5173` | `https://chess.kajalcyclestores.com` | Pages allowed to use the API with the cookies. No `*`     |
| `DATABASE_URL`      | Neon                    | Neon                                 | Contains the password: `.env` only                        |
| `JWT_SECRET`        | random                  | random, different                    | Signs the login tokens. 32+ characters                    |
| `ACCESS_TOKEN_TTL`  | `15m`                   | `15m`                                | Number + s/m/h/d                                          |
| `REFRESH_TOKEN_TTL` | `7d`                    | `7d`                                 | How long a user can stay away without being logged out    |

Optional, outside the app: `DATABASE_URL_DIRECT`, used only by `npm run db:migrate` (Neon's
direct string, no `-pooler`; unset → `DATABASE_URL`), and `TEST_DATABASE_URL`, on EC2 only, used
only by `npm run db:cleanup-test` (see
[Test database cleanup](#test-database-cleanup-daily-on-ec2)).

**Where values come from:** real environment variables first, then `.env`. Tests set every
variable themselves ([tests/setup-env.ts](tests/setup-env.ts)), so `.env` can't change them.

**Adding a variable:** add one line to `envSchema` in `env.ts`, document it in `.env.example`,
give it a test value in `tests/setup-env.ts`, then use it via `import { env } from './config/env.js'`.

---

## 7. Adding an HTTP endpoint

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

---

## 8. Errors and error codes

Every error response has the same shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "path": "id", "message": "Must be a valid game id" }],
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
`ForbiddenError` (403), `NotFoundError` (404), `ConflictError` (409),
`InternalError` (500). Adding a new kind = one new class in
[http-errors.ts](src/lib/errors/http-errors.ts).

Anything else that is thrown (a bug, a failed outside API call) becomes `500 INTERNAL_ERROR`. The
real message is **never** sent to the client; it is logged with its stack trace.

### Codes used so far

| Status | Code                   | When                                                            |
| ------ | ---------------------- | --------------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`     | Input failed a zod schema                                       |
| 400    | `INVALID_JSON`         | Body is not valid JSON                                          |
| 400    | `MALFORMED_URL`        | URL has broken encoding (e.g. `%E0`)                            |
| 401    | `MISSING_TOKEN`        | No session cookie (not logged in)                               |
| 401    | `INVALID_TOKEN`        | Token unknown, expired or fake                                  |
| 401    | `TOKEN_EXPIRED`        | Access token expired: `POST /auth/refresh`, then try again      |
| 401    | `INVALID_CREDENTIALS`  | Login: wrong username/email or password                         |
| 403    | `NOT_A_PLAYER`         | Cancelling a game you are not in                                |
| 403    | `FORBIDDEN_ORIGIN`     | POST/DELETE from a page whose origin isn't allowed (CSRF check) |
| 404    | `ROUTE_NOT_FOUND`      | No route for this method + URL                                  |
| 404    | `GAME_NOT_FOUND`       | No game with this id (or it was removed)                        |
| 409    | `USERNAME_TAKEN`       | Sign-up: username already used                                  |
| 409    | `EMAIL_TAKEN`          | Sign-up: email already registered                               |
| 409    | `GAME_FULL`            | Joining a game that already has two players                     |
| 409    | `GAME_NOT_WAITING`     | Cancelling a game someone has already joined                    |
| 413    | `PAYLOAD_TOO_LARGE`    | Body over 100 kb                                                |
| 415    | `UNSUPPORTED_ENCODING` | Body is compressed in a way the server can't read               |
| 500    | `INTERNAL_ERROR`       | A bug or an unexpected failure                                  |
| 503    | `TOO_MANY_LIVE_GAMES`  | Creating a game while the server holds `MAX_LIVE_GAMES` games   |

WebSocket errors use the same codes where they mean the same thing (`GAME_NOT_FOUND`,
`INTERNAL_ERROR`), plus `INVALID_MESSAGE`, `NOT_AUTHENTICATED`, `NOT_A_PLAYER`,
`GAME_NOT_ACTIVE`, `GAME_OVER`, `NOT_YOUR_TURN`, `ILLEGAL_MOVE`, `DRAW_TOO_EARLY`,
`DRAW_ALREADY_OFFERED`, `NO_DRAW_OFFER`, `GAME_NOT_FINISHED`, `REMATCH_ALREADY_OFFERED` and
`NO_REMATCH_OFFER`. See [WebSocket](#websocket) for those and the close codes.

### Logs

- Each request produces **one** log line: method, URL, status, client IP, duration, request ID,
  and the error `code` if there was one. (IP addresses can count as personal data, e.g. under
  GDPR. Check how long you keep logs.) Successful `/health` and `/admin` requests are not logged: health
  checks would flood the logs, and looking at the dashboard would add to them.
- Every entry is written as one JSON line, locally and in production; there are no levels to
  switch off.
- Saved in the `logs` table only with `APP_ENV=production`. In development they stay in the
  console, so the admin dashboard's logs page is empty locally.
- Bugs (500s) also get a separate `unhandled error` line with the stack trace.
- Use the logger in your own code: `logger.info('game started', { gameId })`. The request ID is
  added automatically.
- Secrets are hidden automatically: fields named `password`, `passwordHash`, `accessToken`,
  `refreshToken`, `authorization`, `cookie` or `params` are logged as `[redacted]`. This only works for
  top-level field names. To protect another name, add it to `SENSITIVE_KEYS` in
  [console-logger.ts](src/lib/logger/console-logger.ts).

---

## 9. Before going live

- [ ] **`.env` on the server**: every variable from [.env.example](.env.example), with production
      values (see [Environment variables](#6-environment-variables)). The server reads `.env`
      from the folder it is started in, so the systemd service needs
      `WorkingDirectory=<the backend folder>` (without it, systemd starts in `/` and the server
      stops at startup with "missing settings").
- [ ] **Health checks**: point your platform's liveness check at `GET /health` and readiness
      check at `GET /health/ready`. Readiness waits at most 2.5 s for the database, so give the
      check a timeout of 3 s or more.
- [ ] **HTTPS**: terminate TLS at your load balancer / platform. **Required**: the session cookie is
      `Secure`, so over plain http the browser drops it and nobody can
      log in or play.
- [ ] **Restarts end live games**: games in progress are in memory, so every deploy or crash
      ends them (finished games are in the database).
- [ ] **Database**: set `DATABASE_URL` (and run `npm run db:migrate` on every deploy that
      brings new migrations). Readiness (`/health/ready`) answers 503 while it is unreachable.
- [ ] **`APP_ENV=production`** in the server's `.env` (the server doesn't start without it), the
      production database tagged `production`, and the test cleanup set up: `TEST_DATABASE_URL` + the cron line (see [Test and production databases](#test-and-production-databases)).
- [ ] **`JWT_SECRET`**: a new random secret, not the one from your computer.
- [ ] **No DEV-ONLY code**: search for `DEV-ONLY` and remove anything marked with it (none
      today).
