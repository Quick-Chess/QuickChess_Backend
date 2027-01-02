# QuickChess — decisions log

Every design decision that is not obvious from the code: what was chosen, what else was
considered, and why. Newest step at the bottom. Update it whenever a decision is made or changed.

Format per entry: **Decision** — why. _Alternatives:_ what was not chosen and why not.

---

## Process

- **Localhost first, no git yet.** Git setup comes after the game runs locally.
- **Build one module at a time**, with options and pros/cons discussed before building.
- **Tests are written after the change is approved**, not together with it (decided at step 5).
  Before approval: type-check, lint and a live run on localhost.
- **`learning-websockets/` is a separate learning project** (now moved out of this folder):
  exercises and hints only; its README is independent of this one.
- **No `server/` subfolder** _(changed after step 7)_. The game server used to live in
  `QuickChess_Backend/server/` because the folder also held `learning-websockets/`. Once that
  moved out and the frontend became its own sibling project (`../QuickChess_Frontend`),
  `server/` was an extra level with nothing beside it, so its contents moved up to the
  project root.

## Step 0 — Project base

- **Reused the `demo-framework` skeleton** (Express 5, TypeScript strict ESM, zod, Jest, layered
  routes → controllers → services, AppError hierarchy, request IDs, logger).
- **Removed the database and user accounts** (Drizzle/Postgres, JWT, refresh tokens, passwords,
  rate limiting). The original stays untouched in `projects/demo-framework` for later.

## Step 1 — Storage: no database for now

- **Everything lives in memory (`Map`s).** Two guests playing a game don't need persistence.
  _Consequences accepted:_ a server restart ends every game and forgets every guest; no game
  history; only one server process can run (no load balancing).
  _Alternative:_ Postgres from day one — slower to build, not needed for the first playable game.

## Step 2 — Guests and games

- **Guest = random token + public id.** Token: 32 random bytes (base64url), sent as
  `Authorization: Bearer`, never shown to others. Public `guestId`: UUID. Name: `Guest-NNNN`.
  _Alternative:_ JWT — needs a secret and expiry handling; a random lookup key is enough when
  everything is in memory anyway.
- **Game id: 8 characters, no look-alike characters** (`0 O o 1 I l` excluded), generated with
  `crypto.randomInt`. Short enough to read out or type; ~10¹⁴ possibilities, so not guessable.
  _Alternatives:_ UUID (too long to share by hand), sequential numbers (guessable).
- **The creator picks the color** (`white`, `black`, `random`; default `random`). `random` is
  decided by the server at creation, so the creator knows their side immediately.
- **Joining is idempotent**: joining a game you're already in returns it unchanged (safe for
  browser retries and for the creator opening their own link). A third person gets `409 GAME_FULL`.
- **`GET /games/:id` is public**: anyone with the id may look (future spectating).
- **Waiting games expire after 30 minutes**; a cleanup runs every 5 minutes.

## Step 3 — WebSocket connection

- **Same port as HTTP, path `/ws`.** One server, one port to open.
- **Authentication by first message** `{ type: "auth", token }`, within 5 seconds, else close
  `4408`; bad/unknown token closes with `4401`.
  _Alternatives:_ token in the URL (ends up in server/proxy logs); token in the
  `Sec-WebSocket-Protocol` header (a hack, misuses the header); cookie (needs CSRF protection and
  cookie setup). Browsers cannot set `Authorization` on a WebSocket.
- **Close codes 4401 / 4408** mirror HTTP 401 / 408 so they are easy to remember; `1001` on shutdown.
- **Errors after auth don't close the connection**: they come back as `{ type: "error", code }`.
- **Heartbeat every 30 s**: a connection that misses one ping is terminated (closed laptops,
  lost Wi-Fi don't send a close).
- **Max message size 16 KB.** Real messages are < 200 bytes.
- **Rooms**: a connection enters one game's room; updates go to every connection in the room
  (one player with two tabs gets both).
- **Services don't import WebSocket code.** They emit "game updated" events
  (`services/game-events.ts`); the WebSocket layer listens and pushes. Keeps services testable and
  lets HTTP actions (e.g. join) reach WebSocket clients.

## Step 4 — Moves

- **Moves are sent over the WebSocket**, not HTTP: the connection is already open and it is faster.
  _Alternative:_ `POST /games/:id/moves` — easy to curl, but two paths to keep in sync.
- **chess.js validates moves**, used only in `game/chess-rules.ts` so it could be replaced.
  _Alternative:_ own rule engine — weeks of work, easy to get castling/en passant/pins wrong.
- **The server is the only judge.** The browser shows a move only after the server's
  `game_state` comes back.
- **The position is rebuilt from the stored FEN for each move.** Simple; enough for legality.
  Repetition draws need the move history (see step 6). _(Replaced in Step 55: one board kept
  per game.)_
- **Check order:** game exists → you are a player → game started → not over → your turn → legal.
  Errors go only to the sender.
- **The move message includes `gameId`** (explicit, no hidden per-connection state). A player who
  moves without `enter_game` still receives the resulting state.
- **Missing promotion piece gets its own message** ("needs a promotion piece") instead of a generic
  illegal move, so the browser can ask which piece. A promotion piece on a normal move is ignored.
- **Square names are checked by the message schema** (`a1`–`h8`), so `z9` is `INVALID_MESSAGE`,
  not `ILLEGAL_MOVE`.

## Step 5 — Clocks

- **10 minutes per player, no increment** (increment is supported in the code, set to 0).
- **Clocks start with White's first move** _(changed at step 7, after trying the test page)_.
  White's first move costs no time and starts Black's clock; from then on every move switches
  the clocks. _Before:_ clocks started only after both first moves (Black's first move was also
  free). The user found that wrong: once White has moved, Black is thinking on their own time.
  _Alternative:_ start at join — White loses time while noticing the opponent arrived.
  Black's 60-second first-move limit (step 6) still applies and runs alongside Black's clock;
  whichever runs out first ends the game (with 10-minute clocks it is always the 60 seconds).
- **The server's clock is the authority.** The browser only displays.
- **Nothing ticks on the server.** Stored: time left per side + when the running clock started.
  Time left = stored − (now − started). Written back when the clock switches.
  _Alternative:_ subtract every 100 ms — drifts, and does work for every game constantly.
- **One `setTimeout` per game** fires when the side to move would reach 0 and ends the game.
  Timers are `unref`'d so they never keep the process alive at shutdown.
- **A move after time ran out is refused (`GAME_OVER`)**, even if the timer hasn't fired yet:
  the clock decides, not the timer.
- **Browsers get a snapshot**: `clock: { whiteMs, blackMs, running }` = time left when the
  message was sent. The browser counts down locally and resets on each update.
  _Alternative:_ send `runningSince` + server time and let the browser compute — needs the
  browser to correct for the difference between its clock and the server's.
  _Not handled:_ network delay (a message takes some ms to arrive, so the browser shows slightly
  more time than is left). Fine on localhost; revisit if players complain.
- **Timeout against a side that cannot checkmate is a draw.** Conservative rule: lone king, or
  king + one bishop/knight against a lone king, cannot win; everything else can.
- **Clock times are in milliseconds** everywhere (integers, no rounding problems).

## Step 6 — Game endings and reconnects

- **One `finished` status for every ending**, with `result: { winner, reason }`. `winner: null`
  means nobody won; `reason` tells a draw from an abort.
  _Alternative:_ a separate `aborted` status — one more status for every client to handle, for
  the same "game over, no winner" outcome.
- **Automatic endings after every move**, in this order: checkmate, stalemate, insufficient
  material, threefold repetition, fifty-move rule (a mate on the 50th quiet move is a mate).
- **Threefold repetition and the fifty-move rule end the game automatically**, as on most
  chess sites. _Alternative:_ the official rules, where a player must claim them (and only
  fivefold / 75 moves are automatic) — needs a "claim draw" action and UI for little benefit.
- **The game is replayed from its move list for every move** (not rebuilt from the last FEN),
  because repetition depends on earlier positions. Cost is negligible (well under 1 ms).
  _Alternative:_ store a list of past positions — faster, but duplicates information.
  _(Replaced in Step 55: the cost was wrong — 31 ms at 300 plies — and one board is now kept per
  game.)_
- **Resignation is allowed at any time while active**, including before the first moves (it
  still counts as a win for the opponent; not turned into an abort).
- **Draw offers:**
  - The offer stays open until the opponent accepts, declines, or **moves** (moving declines).
  - The offerer's own moves don't cancel it.
  - Offering when the opponent already offered = accepting.
  - Offering twice → `DRAW_ALREADY_OFFERED`; accepting/declining without an offer →
    `NO_DRAW_OFFER`.
- **First-move limit: 60 seconds per side** (White after the join, then Black after White's
  first move). Missing it aborts the game (`reason: "aborted"`, no winner).
  `firstMoveMsLeft` is sent like the clocks (time left at sending; the browser counts down).
- **One timer per game for the next deadline**: the first-move deadline before both first
  moves, the running clock after. Deadlines are checked again on every action, so an action
  arriving just after a deadline is refused even if the timer is late.
- **Reconnect = connect again from scratch** (`auth` + `enter_game` → full state). No special
  reconnect message or session resume.
- **The clock keeps running while a player is disconnected.** A player who doesn't come back
  loses on time. _Alternative:_ pause on disconnect — lets a losing player stall forever.
- **Presence**: `opponent_presence { connected }` goes to the opponent when a player's last
  connection to the game closes, or their first one opens. Extra tabs change nothing. The entering
  player is told the opponent's current presence.
- **Finished games are NOT removed from memory** (decided by the user): memory is allowed to
  grow for now; removal stays a manual job for later. A finished game is a few KB (most of it
  the move list), so thousands of games fit in a few tens of MB. A server restart clears
  everything. See open items.

## Step 7 — Test page _(removed in Step 23)_

- **Served by the game server at `/play/`** (`express.static` on `public/play`). Same origin
  as the API and WebSocket: no CORS setup, nothing extra to run.
  _Alternative:_ a separate frontend project/dev server — more setup for a test page.
- **Plain HTML, CSS and JavaScript; no libraries, no build step.** Pieces are Unicode glyphs;
  moving is click-the-piece, click-the-square.
  _Alternative:_ a board library (drag and drop, legal-move hints) — nicer, but adds a
  dependency and a CDN or bundler; left for the real frontend.
- **The page knows no chess rules.** It never checks legality itself; it sends the move and
  shows the server's answer or error. Keeps the server the only judge and the page tiny. Cost:
  no legal-move highlighting.
- **One guest per browser tab** (token in `sessionStorage`). Two tabs = two players, so one
  person can test both sides; a refresh keeps the player. _Alternative:_ `localStorage` —
  survives closing the tab, but every tab of the browser would be the same player.
- **Reconnect automatically** after a dropped connection, waiting 1 s, 2 s, 4 s … up to 10 s.
  Close code 4401 (unknown token, e.g. after a server restart) stops retrying.
- **Joining always goes through `POST /games/:id/join`**, also for the creator (it is
  idempotent), so opening a `?game=ID` link works the same for both players.
- **Helmet's security headers stay on for the page.** Scripts are external files (no inline
  scripts or `onclick` attributes), which the default policy allows.
- **The page is served in every environment** for now; to be removed or limited to
  development once a real frontend exists (listed in the README's "Before going live").
- **The clock rule was changed after trying the page** (see step 5): White's first move starts
  Black's clock.
- **Tests only check that the files are served** (status, content types, redirect, security
  header). The page's behavior was checked by hand in Chrome (create as Black, join as White,
  moves, clocks, draw offer, refresh/reconnect). _Not tested by hand:_ promotion buttons, resign
  (its confirm dialog), the look of checkmate/abort messages.

## Step 8 — User accounts (saved in a file for now)

- **Accounts are saved in a JSON file** (`USERS_FILE`, default `data/users.json`, gitignored)
  so they survive a server restart. Temporary: the plan is Neon Postgres. Only
  `repositories/users.repository.ts` knows about the file, so the database will replace that
  one file. _Alternative:_ the database right away — chosen to come later, one step at a time.
- **The user fields match the planned `users` table:** `id` (UUID), `username` and `email`
  (lowercase, unique), `passwordHash`, `createdAt`, `updatedAt`.
- **Safe file writes:** whole file rewritten on every change, to a temp file first and then
  renamed (a crash never leaves half a file); one write at a time; a sign-up only succeeds
  once the file is written. A file that can't be read stops the server at startup instead of
  being overwritten (which would delete every account).
- **Passwords: bcrypt, cost 12** (from demo-framework; package changed in Step 41). Login with an unknown name takes as
  long as a wrong password, and both return the same `INVALID_CREDENTIALS`, so nobody can
  find out which accounts exist.
- **Login token: one signed JWT, valid 7 days** (`JWT_SECRET`, `JWT_TTL`). Checked by its
  signature, so it keeps working after a restart with no lookup. The app refuses to start in
  production with the built-in dummy secret.
  _Alternative:_ demo-framework's short access token + refresh token — safer (short-lived,
  can be revoked), but needs refresh tokens stored and renewal logic in the frontend; worth
  doing with the database.
- **Login field accepts username or email** (`{ login, password }`): contains `@` → email.
  Usernames can't contain `@`.
- **Endpoints:** `POST /auth/signup`, `POST /auth/login`, `GET /auth/me`. No logout endpoint:
  logging out = the browser deletes the token.
- **Not in this step:** playing games as a logged-in user (games still need a guest token),
  the frontend screens, the Neon database.

## Step 9 — Guests and logged-in users play games

- **One player identity for both:** `Player { playerId, name, kind: 'guest' | 'user' }`.
  `playerId` is the guest's id or the account id; `name` is `Guest-NNNN` or the username.
  Games store players in this shape, so the game code doesn't care which kind it is. The API
  field `guestId` in games became `playerId` (+ `kind`).
  _Alternative:_ separate `guest`/`user` fields on each seat — every check would need two cases.
- **Game endpoints and the WebSocket accept either token** (`requirePlayer`,
  `services/players.service.ts`): first looked up as a guest token, otherwise checked as a login
  token and the account looked up. Unknown/expired → `401 INVALID_TOKEN` (HTTP) or close `4401`
  "Unknown or expired token" (WebSocket). `/guests/me` still only takes guest tokens.
- **WebSocket auth is now asynchronous** (checking a login token). Any message sent before
  `authenticated` arrives closes the connection with 4401, as before: clients must wait.
- **`authenticated` now carries `player`** instead of `guest`.
- **One account = one player.** The same user in two tabs is the same player, so you can't play
  yourself with one account (use a guest in another browser/private window to test).
- **Tests:** the tests' users file now goes to a temp folder (`tests/setup-env.ts`), never the
  real `data/users.json`.

## Step 10 — A player's recent games

- **`GET /games/mine`** (guest or login token): the games you are in, newest first, at most
  10, as short summaries (`gameId`, `status`, `yourColor`, `opponent`, `result`,
  `movesPlayed`, dates), not whole games. Used by the lobby's "Your recent games".
- **Found by going through every game in memory.** Fine at this size; the database will index
  games by player.
- **Deadlines are checked while listing**, so a game whose time ran out shows as finished even
  if its timer hasn't fired yet.
- **Registered before `/games/:id`**, so "mine" is not taken as a game id.
- A guest only sees the current guest's games (a new guest is a new player). A user sees their
  games across logins, until the server restarts (games are in memory).

## Step 11 — Undo (takeback) and rematch

**Takeback** (the user asked: undo valid for 5 seconds).

- **The opponent must accept** (the user's choice). _Alternative:_ instant undo without asking —
  faster, but the opponent may already be thinking about the move.
- **3 per player per game; only accepted ones count** (the user chose 3). One request per move,
  so declined requests can't be repeated to annoy the opponent.
- **Ask within 5 s of your move, while it's still the opponent's turn.** The server allows 1 s
  extra (`TAKEBACK_GRACE_MS`) for the request's trip over the network; the browser shows 5 s.
  The request then stays open until the opponent accepts, declines, or plays a move (which
  declines it, as with draw offers).
- **Your first move can't be taken back.** The 60-second first-move rule depends on first moves;
  undoing one would need to restart that countdown. Not worth the complexity.
- **On accept, both clocks go back to what they showed when the move was played.** The time the
  request took costs nobody; the requester's clock runs again. Stored per move in
  `game.lastMove` (server-only, not sent to browsers). _Alternative:_ keep the clocks as they are
  (as some sites do) — the opponent would lose the time spent deciding.
- **Only the last move, once.** After a takeback, `lastMove` is cleared, so the move before it
  can't be taken back too. An open draw offer is cleared (it was made in another position).
- **`game.takebackMsLeft`** tells the browser how long the Undo button can be shown, counted down
  like the clocks.
- New WebSocket messages `request_takeback`, `accept_takeback`, `decline_takeback`; errors
  `TAKEBACK_NOT_ALLOWED`, `TAKEBACK_TOO_LATE`, `NO_TAKEBACKS_LEFT`, `NO_TAKEBACK_REQUEST`.

**Rematch** (the user asked: after a game, ask the opponent to play again).

- **Offer → accept/decline, like draw offers**, on finished games only (`GAME_NOT_FINISHED`
  otherwise). Both offering = accepted. A decline is remembered (`declinedBy`) so the offerer is
  told; they may offer again.
- **On accept the server creates the new game itself**, with the same players and **colors
  swapped**, already active (both players are there), so the 60-second first-move rule starts at
  once. The finished game records `rematch.nextGameId`; its `game_state` tells both browsers
  where to go. _Alternative:_ the accepting browser creates and joins a game over HTTP — two
  requests and a race between the two browsers.
- New WebSocket messages `offer_rematch`, `accept_rematch`, `decline_rematch`; errors
  `REMATCH_ALREADY_OFFERED`, `NO_REMATCH_OFFER`, `GAME_NOT_FINISHED`.
- Checked with a script against the service (undo refused for a first move and for the other
  player, accepted undo restores the position and turn, a move declines a request, rematch swaps
  colors). Tests still to write after the user's approval.

## Step 12 — WebSocket logs _(removed in Step 23)_

> **Temporary: for debugging and testing in development only. To be removed later** (the
> user's decision). See "Open items".

- **One `debug` line per event that fires**, named after the event (the user asked to see the
  events, not just messages): `event: connection`, `event: message ← move`, `event: close`
  (code, reason), `event: error`, `event: pong`; the internal `event: game-updated` (which
  connections it is sent to); `room: enter` / `room: leave`; `heartbeat: ping`; and
  `send → game_state` for each message sent. Shown with the dev default `LOG_LEVEL=debug`;
  `LOG_LEVEL=info` hides them (production default).
- **Each connection gets a short id** (`c1`, `c2`, …) so one browser tab can be followed; lines
  also carry the player's name.
- **Summaries, not whole messages** (`realtime/message-log.ts`): `game_state` shows status, move
  count, last move, clocks, offers and result instead of the full game. **The auth token is
  never logged.**

## Step 13 — Absent players lose (opening move, activity check, disconnects)

**Goal (the user's words, summarised):** a player may think as long as their clock allows; the
rules only catch a player who is **not there** (gone, or lost their connection), so the
opponent doesn't wait until the end of the 10 minutes.

- **Opening move: White only, 60 s, missing it loses** (`no_first_move`). Covers "both joined,
  nobody starts". Black has no such limit: White's opening move starts Black's clock at once.
  This replaces Step 6's "aborted, nobody wins" (`aborted` no longer exists). _Alternative
  (recommended, not chosen):_ keep the abort, so someone who joins and walks away doesn't hand
  out a free win.
- **Activity check, not a move limit** (`abandoned`). After the opening move, the side to move
  must show activity at least every 3 minutes: a move, or any click / key / scroll / mouse
  movement on the game page (the page sends `still_here`, at most every 30 s). After 2 minutes
  without any, the page asks "Are you still there? [I'm here]" with a 1-minute countdown.
  Thinking for 8 minutes is fine as long as the player is at the page. The waiting player is
  not checked (they are not expected to act). Deadline: `game.inactivityDeadline`
  (server-only; browsers get `inactivityMsLeft`), restarted by moves, accepted takebacks and
  `still_here` from the side to move.
  - _First version (replaced the same day):_ "no move for 3 minutes loses" — wrong, it forced
    moves; the user wants to check presence, not speed.
- **Disconnect: 1 minute to come back** (`disconnected`). The WebSocket layer tells the service
  which players have a connection in the game's room (`syncPresence`) whenever someone enters
  or leaves, and on every game update (so a player who joined over HTTP but never connected is
  counted too). A player with no connection gets `disconnectDeadline` = now + 1 min; coming back
  clears it. Applies to both players, not only the side to move. Browsers get
  `disconnectMsLeft` per color and show the opponent's countdown.
  - Detection speed: a closed tab or refresh is seen at once; a lost network only when the
    heartbeat notices (up to ~60 s with the 30 s ping), then the 1-minute countdown starts.
    **Heartbeat kept at 30 s** (the user's decision): up to ~2 minutes in total until a player
    with a lost network loses is fair. _Alternative:_ 10–15 s — faster detection, a little
    more traffic.
- **The absent player always loses, never a draw** (unlike `timeout` with insufficient
  material): the user wants absence to lose.
- **If several deadlines passed** (server busy, late timer), the one that passed first decides.
- **Entering a game sends exactly one `game_state`** to the entering tab: if the presence change
  already sent one to the room, the handler doesn't send a second.
- Tests updated for the changed rules (White-only first move; clock-timeout tests bring White's
  clock to 90 s with moves under 3 minutes each; the WebSocket setup expects the extra state when
  the opponent arrives). Checked with scripts: activity from the waiting player changes nothing,
  from the side to move resets the check; disconnect → back in 30 s cancels; away 60 s loses.
  New tests for these rules still to write after approval.

## Step 14 — Tests for steps 8–13 (after approval)

Written once the user confirmed everything works on localhost. 221 → 287 tests.

- **Service (`games.service.test.ts`)**: takeback (accept restores position and both clocks,
  decline, a move declines it, first moves can't be undone, only once per move, 5 s + 1 s grace,
  3 per player, draw offer cleared), rematch (colors swapped, mutual offer, no second game,
  decline, errors), activity check (starts after White's opening move, 3 min → `abandoned`,
  `still_here` only counts for the side to move), disconnects (`syncPresence`: 60 s, coming back
  cancels, a passed deadline ends the game on the next sync), `listGamesOf`.
- **Accounts (`tests/integration/http/auth.test.ts`)**: sign-up, login by username or email,
  same 401 for wrong password and unknown user, `/auth/me` with changed / expired / guest
  tokens, playing with a login token, `/games/mine`.
- **Users file (`tests/unit/repositories/users.repository.test.ts`)**: survives a reload,
  simultaneous sign-ups, broken file stops loading and is left untouched, a failed save doesn't
  create the user.
- **WebSocket**: takeback, rematch, `still_here`, the reconnect countdown, login with an account
  token.
- **Every test uses its own users file in the temp folder**, never `data/users.json`.
  The WebSocket account test creates the user directly (no bcrypt): it tests the token, not the
  password. _Alternative:_ sign up over HTTP — slower (bcrypt) and already covered in auth tests.
- **Accounts tests take ~20 s** because bcrypt is slow on purpose (12 rounds). _Alternative:_
  fewer rounds in tests — faster, but then tests don't run the real setting. Kept as is.

## Step 15 — Database tables (Neon Postgres)

First part: the tables and the migration only. The app doesn't use them yet (next part:
connect, then move accounts and finished games into them).

- **Drizzle ORM + drizzle-kit migrations**, as in demo-framework: tables written in TypeScript
  (`src/db/schema/`), `npm run db:generate` writes a numbered SQL file into `drizzle/` (no
  database needed, reviewed before running), `npm run db:migrate` runs the files not yet
  applied and records them in the database. _Alternatives:_ Prisma — own schema language and a
  code-generation step, nothing to reuse; plain SQL files — no type-safe queries, more code.
- **Driver: `pg` (node-postgres), a TCP connection pool** (the user's choice, after comparing):
  the server is one long-running process (it must be, for WebSockets), which is what a pool
  suits; full transactions (a game + its moves, all or nothing). _Alternative:_
  `@neondatabase/serverless` — made for serverless functions; no benefit here. Only
  `db/client.ts` (next part) will know the driver.
- **Two connection strings:** `DATABASE_URL` for the server; optional `DATABASE_URL_DIRECT`
  (Neon's direct string, without `-pooler`) for migrations, as Neon recommends for schema
  changes. Only in `.env`; `drizzle.config.ts` falls back to `DATABASE_URL`.
- **Tables** (`drizzle/0000_create_users_games_moves.sql`):
  - `users`: same fields as the JSON file (id uuid, username / email unique lowercase,
    password_hash, created_at, updated_at).
  - `games`: one row per finished game: each side's user id (null for a guest), name and kind;
    winner (null = draw), end reason, time control, final clocks, final position, move count,
    `rematch_of`, created / started / ended. Indexes on both user id columns (an account's
    games and win/loss record).
  - `moves`: game id + ply (1, 2, 3…) as the key; color, from / to square, promotion, SAN,
    and `clock_ms_left` (the mover's time after the move; the user wanted move times).
- **What is saved** (the user's decision):
  - account vs account: the game row + all its moves;
  - account vs guest: the game row only (for the account's win/loss record), no moves;
  - guest vs guest: nothing.
    _Alternatives:_ save all games (guests can never find them again); never save moves.
- **Saved when the game finishes**, in one transaction (the user's choice). Live games stay in
  memory, so moves are as fast as before; a restart still loses games in progress.
  _Alternative:_ insert at start and on every move — survives restarts in the database, but
  every move waits for the database, and restoring live games (clocks, timers) is extra work.
- **Taken-back moves are not saved**; only the final move list.
- **Fixed lists as Postgres enums** (`color`, `player_kind`, `game_end_reason`): the database
  refuses other values. A compile-time check in `enums.ts` fails if `GameEndReason` gets a
  value the enum lacks. Adding a value later = a small migration. _Alternative:_ text columns
  (with or without CHECK constraints) — no type in the database, or the same migration cost.
- **Deleting an account** (built in Step 105) keeps its games, unlinked (`ON DELETE SET NULL`);
  deleting a game deletes its moves (`CASCADE`).
- **Existing accounts in `data/users.json` are not copied** (the user's choice: start empty).
- **`drizzle/` is excluded from Prettier** (generated files).

### Step 15, part 2 — the app uses the database

The migration was run by the user (tables created). Then:

- **`src/db/client.ts`**: one `pg` pool (at most 10 connections; idle connections closed
  after 30 s; 10 s to connect or fail) + Drizzle. An `error` listener on the pool keeps a
  connection closed by Neon (e.g. scaling to zero) from crashing the process.
- **The server refuses to start without `DATABASE_URL`**, and checks the connection
  (`select 1`) at startup: a wrong URL is seen at once, not at the first sign-up.
  `/health/ready` answers 503 while the database can't be reached. Shutdown closes the pool.
- **Accounts → `users` table.** `users.repository.ts` keeps its function names (now async);
  only it knows the table. Duplicate usernames/emails are refused by the database's unique
  constraints (Postgres error 23505 + the constraint name → `USERNAME_TAKEN` / `EMAIL_TAKEN`),
  so two simultaneous sign-ups can't both win. An id that isn't a UUID matches nobody (checked
  before querying, so Postgres doesn't throw). The JSON users file and `USERS_FILE` are gone;
  `data/users.json` is no longer read (can be deleted). Old login tokens point to accounts
  that don't exist any more → 401 → the frontend shows the login screen.
- **Finished games → `games` + `moves`** (`services/game-records.service.ts` applies the save
  rules, `repositories/games.repository.ts` writes): called from `finishGame`, so every way a
  game can end is covered. One transaction (game + moves). **Runs in the background**: the
  players never wait for the database, and a failed save is logged (`could not save finished
game`) without affecting the game. _Alternative:_ wait for the save before telling the
  players the game ended — slower end of game, and a database problem would block it.
- **Each move now records the mover's clock** (`clockMsLeft`, after the increment), so
  `moves.clock_ms_left` can be filled. It is also sent to browsers (frontend types updated).
  The chess rules return the move without it (`ChessMove`); the game service adds it.
- **Rematches remember their first game** (`rematchOf`). If that game wasn't saved (its save
  failed), the link is dropped and the rematch saved without it (Postgres 23503 on the
  `rematch_of` link → retry with null).
- **Tests never touch Neon**: `tests/setup-env.ts` removes `DATABASE_URL`, and without it the
  two repositories keep accounts and saved games in memory (same rules). The old users-file
  tests were removed (that behaviour no longer exists). Tests for the database itself and for
  the save rules: after approval. _Alternatives:_ a separate test database (a Neon branch) —
  tests the real SQL but needs a network and setup; mocking the repositories in each test —
  more test code.
- Checked live: a separate server on port 3099 connected to Neon and `/health/ready` answered
  200 (read only; nothing written).

## Step 16 — History and win/loss record from the database

- **`GET /games/mine` merges memory and database for accounts**: the games in memory (waiting,
  in progress, recently finished) plus the account's saved games; a game in both is listed
  once, from memory (it is more current). Newest first, max 10. Guests: memory only (their
  games are never saved, and a guest is a new player after a restart).
  _Alternative:_ database only for finished games — but a game finishes a moment before its
  background save completes, so it could briefly vanish from the list.
- **`canOpen` on each line**: `false` for a game only in the database. The game page works on
  live games in memory, so such a game is listed without a link. _Alternative:_ a read-only
  page for saved games — a separate feature, not built yet.
- **Guest opponents in saved games have `playerId: null`** (guest ids aren't saved). The
  summary's opponent type allows it; the lobby only shows name and kind.
- **`GET /games/mine/record` → `{ played, wins, losses, draws }`**, counted by Postgres in one
  query (`count(*) filter (where …)`, using the two user-id indexes). Only saved games count,
  so games in progress don't. A guest → `403 ACCOUNT_REQUIRED` (not 401: the token is valid,
  and the frontend treats 401 as "log in again"). _Alternative:_ count in JavaScript after
  loading every game — fine now, wasteful as history grows.
- Checked against Neon with a read-only script (an unknown account → `[]` and all zeros).

## Step 17 — Rematch window, Past games and replay (replaces Step 16's merged list)

The user decided: server memory is only for live games and the rematch window; finished games
live in the database. The lobby no longer lists finished games; a Past games page does.

- **Rematch window: 2 minutes, or until either player leaves, whichever comes first** (the
  user's choice). "Leaves" = no open WebSocket connection to the game: closing the tab,
  reloading, going to the rematch, losing the network. A player already gone when the game
  ends (e.g. lost by disconnecting) closes it at once: no rematch is possible then.
  - Then: `rematch.closed = true`, one last `game_state` so the pages hide the Rematch button,
    and the game is removed from memory (`closeFinishedGame`). The 2-minute timer is in the
    service; the "a player left" check is in the WebSocket layer, which knows the connections.
  - _Alternative:_ 5 minutes, or 2 minutes regardless of leaving. Rejected by the user: memory
    should hold a finished game only while a rematch is still possible.
  - Side effect: reloading the page right after a game ends ends the rematch window (the
    reload disconnects first). The page then opens the replay for an account (see below).
  - Replaces Step 6's "finished games are never removed".
- **`GET /games/mine` = current games only** (waiting or in progress, from memory) for the
  lobby. `canOpen` and the memory + database merge from Step 16 are gone.
- **`GET /games/history?result=&page=`** (accounts only): 20 per page, newest first by
  `ended_at` (then id, for a fixed order). Filter: all / win / loss / draw, done in SQL with the
  user's color (`case when white_user_id = … then 'white' else 'black'`). Two queries run
  together: the page (`limit` + `offset`) and the total (`count(*)`), for the page numbers.
  - _Alternative:_ "load more" with a cursor (faster for very deep pages). The user asked for
    page navigation, which needs the total and page numbers; `offset` is fine at this size.
    `page` is capped at 10000.
  - A page past the end returns an empty list (not an error), with the real `totalPages`.
- **`GET /games/history/:id`** for the replay: the game row and its moves (ordered by `ply`).
  Only its two players can see it; for anyone else it is `404`, the same as a missing game,
  so game ids can't be probed. _Alternative:_ public like `/games/:id`. Chosen private
  because it's "your past games".
- **Time-control filter later**: the user will add other time controls (3+2, 10+0); the
  `initial_ms` / `increment_ms` columns already exist, so it will be one more condition.
- Checked live on a separate server (port 3099), as a guest only (nothing written):
  `/games/mine` → 200, history routes → 403 `ACCOUNT_REQUIRED`, `page=0&result=wins` → 400.

## Step 18 — Draw offers only after the first move

- **`offer_draw` before any move → `409 DRAW_TOO_EARLY`** ("A draw can be offered only after
  the first move"), sent to the sender only. Found when a game was drawn by agreement with 0
  moves. "First move" = White's first move (at least one move in the game).
  - _Alternative:_ wait until both sides have moved. Not chosen: the user asked for "after
    the first move".
  - _Alternative:_ allow it and let players agree to anything. Rejected: a 0-move draw is
    almost always a mistake or a way to farm results.
- Accepting / declining is unchanged (there can't be an offer to answer before move 1).
- Existing draw tests now play 1. e4 e5 first.
- **Any move ends an open draw offer** (changed after Step 19). Before: only the opponent's
  move declined it; the offerer could offer on their own turn, move, and the offer stayed.
  Now the offer lasts until the next move by either player: the opponent's move declines it,
  the offerer's move withdraws it.
  - _Alternative:_ keep the offer across the offerer's own move (as lichess does). Rejected
    by the user: an offer belongs to the position it was made in.

## Step 19 — Tests for Steps 15–18 (after approval)

- **No database in tests**, as before: `tests/setup-env.ts` removes `DATABASE_URL`, so the
  repositories use their in-memory stand-ins. The tests check the rules (what is saved, who
  sees what, filters, pages, the record); they never touch Neon.
  - _Not covered:_ the SQL itself (the `count(*) filter`, the `case when` color, the
    order/limit/offset, the transaction and the `rematch_of` fallback). That needs a real test
    database (e.g. a separate Neon branch, or Postgres in Docker). Open item.
- **`tests/unit/services/game-records.service.test.ts`** (new):
  - save rules: account vs account → row + moves (ply, SAN, clock); account vs guest → row
    only; guest vs guest → nothing; a rematch is saved with `rematchOf`.
  - `listPastGames`: newest first, from the account's side (color, opponent, outcome,
    `hasMoves`), each result filter, 20 per page with 21 games, a page past the end, guest →
    `ACCOUNT_REQUIRED`.
  - `getPastGame`: moves in order, no `promotion` key when none, a guest game has no moves,
    other people's games = missing games (404), guest → 403.
  - `playerRecord`: wins/losses/draws as either color.
- **`tests/integration/http/past-games.test.ts`** (new): the three routes over HTTP, including
  query validation (400), 401 without a token, 403 for guests, 404 privacy, and that
  `/games/mine` no longer lists finished games. Accounts are made with `createUser` +
  `createLoginToken` (no bcrypt, so the tests stay fast).
- **Rematch window** (`games.service.test.ts`, fake timers): removed exactly at 2 minutes with
  one last `closed: true` update; an open offer is dropped; `closeFinishedGame` ends it early
  and cancels the timer; it ignores live/missing games; a rematch game is not affected;
  `clearGames` clears the timers.
  - Over WebSocket (`ws.test.ts`): both still on the page → the game stays; a player leaving →
    the other gets `rematch.closed` and `GET /games/:id` is 404; a game ending while a player
    is away → closed at once.
- **Draw rule**: `DRAW_TOO_EARLY` for both sides before move 1 (service and WebSocket; the
  error goes to the sender only), allowed after White's first move.
- 323 tests (42 new).

## Step 20 — Cancelling a game nobody has joined

- **`DELETE /games/:id`** (creator's token) → 204: the waiting game is removed from memory,
  so its link says "no live game". Nothing is saved (no game was played). Used by the
  frontend when the creator leaves the page (they're asked first).
  - 409 `GAME_NOT_WAITING` once someone has joined: from then on leaving is covered by the
    absence rules (disconnect, first move); 403 `NOT_A_PLAYER` for anyone else.
  - _Alternative:_ a WebSocket message (`cancel_game`). Chosen HTTP: it's a one-off request
    from a page that is about to leave, and needs no room or connection.
  - _Alternative:_ cancel automatically when the creator's last connection closes. Rejected:
    a reload or a short network drop would then cancel the game the creator is waiting on.
    Closing the tab therefore still leaves the game until the 30-minute clean-up.
- Tests: service (cancel, someone joined, not the creator, unknown) and HTTP (204 then 404,
  409, 403, 401, 400). 330 tests.

## Step 21 — No inactivity rule; leaving the page counts as being away

- **Removed the 3-minute activity check** (`INACTIVITY_TIMEOUT_MS`, `inactivityDeadline`,
  `inactivityMsLeft`, `markActive`, the `still_here` message). A connected player who stops
  moving is not ended early: their clock runs, and they lose on time.
  - _Why (user's decision):_ the opponent should simply wait for the idle player's clock to
    run out. The check punished thinking with the page open but untouched.
  - `abandoned` stays in `GameEndReason` and the database enum: older saved games use it.
    Nothing produces it any more. (Removing a Postgres enum value needs a migration that
    rewrites those rows; not worth it.)
  - `still_here` is now an unknown message → `INVALID_MESSAGE`.
- **Leaving the game for another tab or app = away** (frontend, see its Step F9): during an
  active game, the page closes its connection when it becomes hidden, so the existing
  disconnect rule applies unchanged: 1 minute to come back, then `disconnected` (loss). The
  server needed no change for this.
  - _Alternative:_ a `page_hidden` / `page_visible` message and a "hidden" flag per
    connection. Rejected: more protocol and state for the same result; closing the
    connection reuses the tested presence and countdown code, and on phones the browser often
    closes it anyway when the app is in the background.
- Tests: the old activity-check tests replaced by "a connected player who stops moving only
  loses on time" and "`still_here` → INVALID_MESSAGE, no `inactivityMsLeft`". 324 tests.
- **Pending (user's request):** at the next database migration, or when the database is
  cleared/reset, remove `abandoned` from the `end_reason` enum and the types (and decide what
  happens to rows that have it) — or remind the user first.
- **Rematch window shortened to 1 minute** (`REMATCH_WINDOW_MS`, was 2): still ends earlier
  if either player leaves. User's choice: a rematch is decided right after the game.

## Step 22 — Undo (takeback) removed (reverses that part of Step 11)

- **Decision (user's call):** undo added more complexity than value, so it is removed entirely.
  It needed a 5 s window plus a network grace period, 3 per player, a "first move can't be
  undone" rule, restoring both clocks, a request/answer flow, and a guard against double
  clicks. All of that was for a feature that is rare in quick games.
- **Removed:**
  - `game/takeback.ts`;
  - the `TAKEBACK_*` constants;
  - `Game.takeback` and `Game.lastMove` (kept only to restore the clocks);
  - `GameView.takebackMsLeft`;
  - the services `requestTakeback` / `acceptTakeback` / `declineTakeback`;
  - the three WebSocket messages and their routing;
  - the log fields;
  - `positionAfter` in chess-rules (used only to undo a move);
  - the error codes `TAKEBACK_NOT_ALLOWED`, `TAKEBACK_TOO_LATE`, `NO_TAKEBACKS_LEFT` and
    `NO_TAKEBACK_REQUEST`.
- **Database:** nothing to change. Takebacks were never saved; the saved moves are the
  moves as finally played.
- `request_takeback` etc. are now unknown messages → `INVALID_MESSAGE`. Nothing sends them
  (the frontend was updated at the same time; the backend's test page never had them).
- _Alternative:_ keep it with stricter rules. Rejected: each rule fixed one edge case and
  added another.
- Tests: the 14 takeback tests removed; one added ("`request_takeback` → INVALID_MESSAGE, no
  `takeback` in the state"). 311 tests.

## Step 23 — Cleanup before the first push

- **Test page removed** (Step 7): `public/play/` (HTML, JS, CSS), the `/play` route in
  `app.ts`, its ESLint browser-globals block and its test. The web app
  (`../QuickChess_Frontend`) replaces it. _Alternative:_ keep it as a debugging tool. Rejected
  by the user: a second client to keep in sync with every protocol change, and a public page
  nobody needs.
- **WebSocket debug logs removed** (Step 12): `realtime/message-log.ts` and the `event:` /
  `room:` / `heartbeat:` / `send →` lines in `ws-server.ts`. Kept: errors (`websocket error`,
  `unhandled websocket error`, `websocket authentication failed`) and the connection `id`
  (used in those error logs). The frontend's logs are still to be removed (its DECISIONS.md).
- **`.gitignore`:** added `.claude/settings.local.json` (personal editor permissions).
- **`data/users.json` deleted** (old local accounts from before the database, with password
  hashes; nothing reads it any more).
- **Dependencies checked:** every package in `package.json` is still used.
- **README proofread** against the code: status table, game/move JSON fields, rematch window,
  env variables, error codes, folder map.
- **`TooManyRequestsError` kept** although nothing throws it yet (user's call): it is ready for
  the rate limiting listed under Open items.
- Tests: the 5 test-page tests removed. 306 tests.

## Step 24 — Coverage report (HTML)

- **Jest's built-in coverage** (Istanbul), with the `html` reporter plus `text-summary` for
  the totals in the terminal. No new package. _Alternative:_ a separate HTML test-results
  reporter (`jest-html-reporters`). Not needed: the user asked for coverage, and Jest
  already writes that report.
- **Two reports:** `npm run test:coverage:unit` (`tests/unit` only → `coverage/unit/`) and
  `npm run test:coverage` (all tests → `coverage/all/`). Separate folders so one doesn't
  overwrite the other. `coverage/` is gitignored.
- **`src` added to Jest's `roots`.** Jest looks for untested files only inside `roots`, so
  with just `tests` the unit report left out the 25 files no unit test imports and showed
  79% instead of the real ~50%. Tests are still only the `*.test.ts` files under `tests/`.
- **V8 coverage engine tried and not used:** with this ESM + ts-jest setup it wrote no report.
- **No minimum coverage enforced** (`coverageThreshold`) yet. Can be added once a target is
  agreed.
- At this step: unit tests ~50% of lines; all tests ~89%.

## Step 25 — `realtime/` renamed to `websocket/`

- **Decision (user's call):** `src/realtime/` → `src/websocket/` and
  `tests/integration/realtime/` → `tests/integration/websocket/`. "Realtime" said when data
  moves, not what the code is; the folder holds the WebSocket server, its messages and its
  connections. The names inside match: `attachRealtime` → `attachWebSocketServer`, `Realtime`
  → `WebSocketServerHandle`, `RealtimeOptions` → `WebSocketServerOptions`, the log tag
  `module: 'realtime'` → `'websocket'`, and "the realtime layer" → "the WebSocket layer" in
  comments. No behaviour change.
- _Alternatives:_ `ws/` (too terse, same as the package name), `live-game/` (misleading: the
  game logic is in `game/` and `services/`), `sockets/` (vaguer), keep `realtime/`.
- Older entries keep the old paths (`realtime/message-log.ts`) as they were at the time.

## Step 26 — The player's own lists moved under `/me`

- **Decision (user's call, option A):**

  | Before                   | Now                      |
  | ------------------------ | ------------------------ |
  | `GET /games/mine`        | `GET /me/games`          |
  | `GET /games/mine/record` | `GET /me/stats`          |
  | `GET /games/history`     | `GET /me/past-games`     |
  | `GET /games/history/:id` | `GET /me/past-games/:id` |

  `mine` (an adjective), `record` (reads like a database record) and `history` (vague) were
  informal. `/me/...` is a common convention for "the logged-in user's own data" and
  separates it from `/games/:id` (any game, by id). New file `routes/me.routes.ts`;
  `games.routes.ts` keeps only create / get / join / cancel, so the "these before `/:id`"
  ordering note is gone. Same controllers, same responses, same errors.

- **URLs are nouns, lowercase, with hyphens**; the HTTP method is the verb. So not
  `/getPastGames` — that form is for function names.
- _Alternatives:_ keep them under `/games` with nouns (`/games/active`, `/games/stats`,
  `/games/finished`) — smaller change, but doesn't say they're _your_ games; one URL with
  filters (`/games?player=me&status=finished`) — hides two data sources (memory and
  database) behind one URL.
- **No aliases for the old URLs**: nothing else uses them; the frontend changed at the same
  time (its Step F17). An old URL like `/games/history` now reaches `GET /games/:id` and gets
  the usual bad-id / not-found error.
- Older entries keep the old URLs as they were at the time.

## Step 27 — Clearer function names; `me.controller.ts`

- **`controllers/me.controller.ts`** (new) holds the four `/me` handlers, so routes and
  controllers pair up one-to-one (`me.routes.ts` ↔ `me.controller.ts`). `games.controller.ts`
  keeps create / get / join / cancel.
- **Renamed** (user's call, all suggestions applied):

  | Before                          | Now                  | Why                                                                                    |
  | ------------------------------- | -------------------- | -------------------------------------------------------------------------------------- |
  | `listMyGames` (controller)      | `listMyCurrentGames` | says which games; matches the service's `listCurrentGamesOf`                           |
  | `getMyRecord` (controller)      | `getMyStats`         | matches `/me/stats`                                                                    |
  | `playerRecord` (service)        | `getPlayerStats`     | starts with a verb like the others                                                     |
  | `recordOf` (repository)         | `statsOf`            | same word everywhere                                                                   |
  | `PlayerRecord` (type)           | `PlayerStats`        | same                                                                                   |
  | `recordFinishedGame` (service)  | `saveFinishedGame`   | "record" meant both _save_ and _wins/losses_; now it only appears as plain English     |
  | `saveFinishedGame` (repository) | `insertFinishedGame` | freed the name for the service; repositories use database verbs (insert / find / list) |

- **Frontend matched** (its Step F17): `listMyGames` → `listMyCurrentGames`, `getMyRecord` →
  `getMyStats`, `PlayerRecord` → `PlayerStats`. The "Your record" heading and the
  `YourRecord` component stay: that's the chess word players see on screen.
- **Kept:** `listPastGames`, `getPastGame` (already clear); `getMe` in `auth.controller.ts`
  and `guests.controller.ts` (each matches its URL, `/auth/me` and `/guests/me`; separate
  modules, so no clash). _(Both replaced by one `GET /me` in Step 28.)_

## Step 28 — One `GET /me`; route files tidied

- **`GET /me` replaces `GET /auth/me` and `GET /guests/me`** (user's call). With the `/me`
  section from Step 26 there were three "me" URLs; now everything about the token's owner is
  under `/me`. It takes either kind of token (`requirePlayer`) and answers
  `{ kind: 'user', user: { id, username, email, createdAt } }` or
  `{ kind: 'guest', guest: { guestId, name, createdAt } }` — the same shape as the
  frontend's session, so it uses the answer as is. _Alternative:_ a flat body with `kind`
  added (`{ kind, id, username, … }`) — the frontend would have to take it apart again.
- **Removed:** the `requireUser` and `requireGuest` middlewares (`require-user.ts`,
  `require-guest.ts`; only these two routes used them), `getUserId`, `getGuest`, both
  `getMe` handlers, and the error code `INVALID_GUEST_TOKEN` (an unknown guest token is now
  `INVALID_TOKEN`, like any other bad token). `readBearerToken` moved into
  `require-player.ts`.
- **New:** `players.service.getProfile(player)` (account from the database, guest from
  memory) and `guests.service.findGuestById` (a second map, guestId → guest).
- **Old URLs:** no aliases; they now give 404 (tested). The frontend changed at the same
  time (its Step F18).
- **Route files tidied:** each has a one-line description and a comment per route; the
  general "how route files work" note moved from `health.routes.ts` to `routes/index.ts`,
  the file people open first.
- Also fixed a stale comment: guest tokens are kept in `sessionStorage`, not `localStorage`.
- Tests: the `/auth/me` and `/guests/me` tests now call `GET /me` (same cases), plus one for
  the old URLs → 404. 306 tests.

## Step 29 — Controller review

- **`gamesService.viewFor(game, playerId)`**: the game plus `yourColor`. Create and join built
  that object separately (and formatted it differently); now both call one function.
- **Every handler's comment lists the errors it can give** (join: 404 / 409 `GAME_FULL`;
  get: 404; past games: 400 / 403), like cancel already did. Reading a controller shows every
  response of its URLs.
- **Import names match**: `gameRecords` → `gameRecordsService`, like `gamesService` and
  `playersService`.
- **`gameIdParams` comment** now says it is also used for `/me/past-games/:id`.
- **Readiness check waits at most 2.5 s** for the database (`READINESS_DB_TIMEOUT_MS`), then
  answers 503. Before, it could wait the pool's 10 s; platforms usually give up on a health
  check after a few seconds, which shows as a timeout instead of a clear "not ready".
  `checkDatabaseConnection(timeoutMs?)` takes the limit as an option: the startup check
  (`server.ts`) keeps the full 10 s, since a sleeping Neon database may take a moment to wake.
  A late answer is ignored; the connection is still returned to the pool.
  _Alternative:_ lower the pool's `connectionTimeoutMillis` — would also cut real queries short.
- Not covered by automated tests (they run without a database); checked live: 200 `ready` in
  ~0.5 s against Neon. 306 tests.

## Step 30 — Services review

- **`playerGameOf(gameId, playerId)`** in `games.service.ts`: "find the game, check you play
  in it" (404 `GAME_NOT_FOUND` / 403 `NOT_A_PLAYER`) was written out three times (cancel,
  in-game actions, rematch actions). Now one function; same errors, same messages.
- **Stale comments fixed:** the timer section listed the removed 3-minute activity check and
  called the first-move rule "abort" (the reason is `no_first_move`).
- **Kept as one file:** `games.service.ts` (~640 lines). Splitting (e.g. timers into their
  own file) would mean sharing the in-memory `games` map and `finishGame` across files; the
  sections already separate the parts.
- No behaviour change. 306 tests.

## Step 31 — Repositories: SQL only; the in-memory versions moved to the tests

- **Before:** every repository function began with `if (!isDatabaseConfigured) { …in memory… }`
  and the files exported test helpers (`clearUsers`, `savedGames`, `clearSavedGames`). That
  branch never runs in the real server (it refuses to start without `DATABASE_URL`); only
  tests used it, because they ran with `DATABASE_URL` removed.
- **Now (user's call, option A):** each repository is an interface (`UsersRepository`,
  `GamesRepository`) with ONE implementation in `src/`: Postgres. The in-memory versions and
  the test helpers live in `tests/support/memory-repositories.ts`; `tests/setup-repositories.ts`
  (Jest `setupFilesAfterEnv`) installs them before every test file through
  `setUsersRepository` / `setGamesRepository`. The functions the services call
  (`findUserById`, `insertFinishedGame`, …) are unchanged, so no service changed.
- **`DATABASE_URL` is required** in `config/env.ts`; `isDatabaseConfigured` and every
  "no database" branch are gone (`db/client.ts`, `server.ts`, the readiness check). Tests set
  a placeholder URL on a closed local port (`tests/setup-env.ts`): the pool only connects on
  the first query, and tests never query, so nothing can reach Neon.
- **Readiness test:** without a database it now checks the 503 "database unreachable" answer
  (a path that had no test); the 200 "ready" answer needs a real database (checked live:
  the server starts, `GET /health/ready` → 200).
- **`User` alias removed** (point 2a of the repository review): accounts are `UserRow`
  everywhere, like `GameRow` and `MoveRow`.
- _Alternatives:_ a real test database (removes the in-memory versions entirely and tests the
  SQL; needs a Neon branch or Docker Postgres — still open); keep the branches in `src/`.
- **`findSavedGameOf` runs its two queries together** (the game, its moves): one round trip
  to Neon instead of two when a replay opens (~20–50 ms). If the game isn't the account's,
  the moves read are discarded, never returned. _Alternative:_ one SQL join — repeats the
  game columns on every move row; more code for the same gain.
- Tests: +1 (`DATABASE_URL` missing → refuses to start). 307 tests.

## Step 32 — WebSocket review

- **Heartbeat 30 s → 10 s** (user's call; reverses "Heartbeat kept at 30 s" from the
  disconnect step). A lost network (closed laptop, Wi-Fi gone) is noticed within 10–20 s
  instead of 30–60 s, so the 1-minute disconnect countdown starts close to when the player
  actually left: ~70–80 s in total instead of up to ~2 minutes. A closed tab or hidden page
  was never affected (the browser closes the connection itself). Cost: one tiny ping every
  10 s per connection. _Alternative:_ keep 30 s and accept the gap for network loss.
- **`enter_game` throws `NOT_A_PLAYER`** (a `ForbiddenError`) instead of building the error
  message by hand, like every game action; `handleMessage` turns both into the same `error`
  message. The browser sees no difference.
- `Connection.id` comment updated (the message logs it was for are gone; it now only tells
  connections apart in the error logs).
- **Not done (user's call):** a per-connection message limit. Each message is small and
  cheaply rejected; not needed at this scale.

## Step 33 — No old data: compatibility code removed

- **Decision (user's call):** there is no old data to keep working; code that existed only
  for older saved rows or older tokens is removed (this replaces the Step 21 "pending" note).
- **`abandoned` end reason removed** (the old 3-minute inactivity rule): from `GameEndReason`,
  the `game_end_reason` enum (`db/schema/enums.ts`), the README table, and the frontend (its
  F19). Migration `drizzle/0001_remove_abandoned_end_reason.sql` rebuilds the enum without
  it (drizzle-kit: column to text, drop the type, create it again, column back). It runs in a
  transaction: if a row still had `abandoned`, it would fail and change nothing.
  **Applied to Neon.** The first run failed on exactly that: one test game (`JEmxbTHh`)
  still had `abandoned`. With the user's go-ahead that one game was deleted (its moves went
  with it; nothing linked to it), then the migration ran. 7 saved games remain.
- **UUID check in `findUserById` removed**: a login token's subject is always a real
  account id (a UUID), so a non-UUID could only come from a token issued before the
  database. Same for the "token from before the switch to the database" comment.
- **Kept (runtime, not old data):** "a guest from before a server restart" (guests live in
  memory, every restart invalidates their tokens) and the `rematch_of` fallback (covers a
  save that fails today).

## Step 34 — `game/` review

- **No logic changes needed:** chess rules, the clock arithmetic and game ids are correct.
- **Comment fixed (`game-id.ts`):** the id alphabet has 56 characters, not 55 (56^8 ≈ 97
  trillion ids, not 83 trillion).
- **`toGameView` reads `disconnectDeadline` directly** (no `?.`/`undefined` handling): every
  game has it. The optional access existed only because two clock tests built games without
  the field; those test games now include it, and a test now checks `disconnectMsLeft`.

## Step 35 — Sessions in an httpOnly cookie (users and guests)

- **Decision (user's call, option B):** the token moves from the response body +
  `Authorization: Bearer` header (kept in the browser's localStorage/sessionStorage) to an
  **httpOnly cookie `qc_session`**, for users **and** guests. Why: any script on the page could
  read localStorage, so an XSS bug could copy a 7-day login token and use it elsewhere; an
  httpOnly cookie can't be read by scripts.
- _Alternative A (not chosen):_ cookie for users only, guests keep a per-tab token. Kept "a
  different guest in each tab" (playing yourself in two tabs), but two sign-in mechanisms.
  Accepted cost of B: one player per browser; testing alone needs a private window or a
  second browser.
- **Cookie** (`lib/auth/session-cookies.ts`): `HttpOnly; SameSite=Lax; Path=/`, `Secure` in
  production. Users: `Max-Age` = `JWT_TTL`. Guests: a browser-session cookie (the server forgets
  guests on restart anyway). Host-only (no `Domain`), so only the API's own host gets it.
- **Endpoints:** signup/login/`POST /guests` set it and return no token; new `POST /auth/logout`
  (204) clears it (only the server can remove an httpOnly cookie). `requirePlayer` reads it;
  the Bearer header is no longer read.
- **CSRF** (the browser now attaches the token by itself): `SameSite=Lax` stops other sites,
  but other subdomains of the same site count as "same site". So one rule
  (`lib/auth/allowed-origins.ts`) checks the `Origin` header: the backend's own origin, or one
  in `CORS_ORIGINS` (dev with it unset: any). Used by CORS (now `credentials: true`), by
  `checkOrigin` on POST/DELETE (403 `FORBIDDEN_ORIGIN`) and by the WebSocket server on every
  connection request (HTTP 403), since CORS doesn't cover WebSockets. No `Origin` header (curl,
  scripts) passes: such clients have no browser cookie to misuse. `CORS_ORIGINS=*` is refused
  in production.
  _Alternative:_ CSRF tokens. More moving parts; the Origin check is enough because every
  browser sends `Origin` on POST/DELETE and WebSocket requests.
- **WebSocket:** the player comes from the cookie on the connection request; the `auth`
  message, the 5-second auth timeout and close code 4408 are gone. The server sends
  `authenticated` or closes with 4401. A message before `authenticated` gets an
  `error NOT_AUTHENTICATED` (no longer a close: closing with 4401 would make the client log out).
  `ALREADY_AUTHENTICATED` is gone.
- **Logs:** a field named `cookie` is now redacted, like `authorization`.
- New dependency: `cookie` (parses the Cookie header, also on the WebSocket request where
  Express isn't involved).
- **Verified live** (port 3099, guests only): 20 checks via script (cookie attributes, 401s,
  Bearer ignored, preflight with credentials, 403 from another origin over HTTP and WebSocket,
  4401 without a cookie, moves, logout expires the cookie), and in the browser with the
  frontend on another origin (`localhost:5174` → `localhost:3099`): guest, reload keeps the
  session, `document.cookie` empty, game against a scripted second guest (e4 e5), logout.
- **Tests not updated yet** (after the user's approval): the integration tests still send
  Bearer headers and the `auth` message.

## Step 36 — Access token + refresh token

- **Decision (user's design):** login gives two JWTs in httpOnly cookies, replacing the single
  7-day JWT. **Access token** (15 min): user id + username, so a request needs no database call
  for authentication. **Refresh token** (7 days): user id + a random 4-character id, recorded
  in the new `refresh_tokens` table.
- **Renewal through one separate request.** Access token expired → `401 TOKEN_EXPIRED`; the page
  calls `POST /auth/refresh` (204, two new cookies, 7 more days) and repeats what failed. The
  user notices nothing. Standard practice, chosen because the app will be deployed.
- **One row per device (user's choice).** _Alternative:_ one refresh token shared by all the
  user's devices; then logging out of the browser would log out the phone.
- **New id on every renewal, and the old refresh token stops working at once.** One click can
  send several requests (Past games: `/me/stats` and `/me/past-games`); all get `TOKEN_EXPIRED`,
  but the page renews once for all of them, so no request ever carries a replaced token.
  _Tried and removed on the way here:_ renewing inside `requirePlayer`, where the second request
  arrives with the replaced token: (a) accept the previous id for 30 seconds (extra columns),
  (b) an error asking to reload the page (poor for real users). Also removed: ending the login
  when an old token comes back (anyone with old stolen tokens could log out all those users).
  Accepted: if a thief renews a stolen token first, the thief keeps the login and the user must
  log in again on that device.
- **The table's key is user id + 4-character id.** So few characters are fine: the token is
  signed, so nobody can try out ids, and the id only has to differ among one user's logins.
- **WebSocket:** expired access token → closed with 4409; the page renews and reconnects.
- **Guests unchanged**, in their own cookie `qc_guest`. Logging in, signing up or becoming a guest replaces the browser's cookies; a login that was
  still open there just expires.
- **Usernames may contain special characters** (`dan@1`, `dan!1`; no spaces), but not be a
  complete email address: someone could take another person's. Login uses the same email regex
  to decide between email and username; text that can be neither → 400 without a lookup.
- _Considered and dropped:_ random tokens checked in the database on every request (a lookup
  per request); a 30-day JWT without any table (can't be ended by logout).
- **Verified live** with in-memory storage and a 5-second access token: 23 backend checks by
  script, and in the browser: Past games after the token expired (several requests, one
  renewal, all succeed), three pages opened at once, the game's WebSocket reconnecting. The
  migration `0002_create_refresh_tokens` was applied to Neon on 2026-12-11; the
  SQL itself has not been exercised there yet. Tests not
  updated yet.

## Step 37 — Guests are deleted; smaller clean-ups

- **Guests leave memory (user's idea):** logout deletes the guest; a guest not active for 24
  hours is deleted by the 5-minute clean-up timer (most guests just close the browser, which the
  server never hears about).
- **`guestsById` removed:** only `GET /me` used it, for `createdAt`. A guest is now
  `{ guestId, name }`.
- **Renewal is one database call:** an `UPDATE` of the row joined with `users`, returning the
  username (was: find the user, then update).
- **Expired refresh token rows** are deleted at login only (a new user has none).
- **Clearer names** (user's request), e.g. `issueTokens` / `renewTokens` / `deleteRefreshToken`,
  `decodedToken`, `signupSchema` / `loginSchema`. `common.validators.ts` deleted (only a test
  used it).

## Step 38 — Logs are also saved in the database

- **Table `logs` (user's design):** `id` + one JSON column, `details`:
  `{ time, level, service, message, context: {…}, data: {…} }`. `context` holds what is known at
  that moment about who and what: `requestId`, `userId` / `guestId`, `username`, `gameId`.
  _(The time moved to its own column, `logged_at`, in Step 51.)_
- **Built on the existing logger:** every entry of level info and above is printed as before and
  saved too, so it is also redacted (passwords, tokens) the same way. `requirePlayer`, login and
  signup put the player in the request context; every later entry of that request gets it.
- **Saved together every 2 seconds**, so a request never waits for its logs; at shutdown and in
  a crash what is left is saved first. Database down: those entries are only in the console.
  _Alternative:_ one insert per entry — simpler, but a database call for every entry.
- `module` in log entries is now `service`. New entries: user signed up, user logged in, game
  created, game joined.
- Migration `0003_create_logs`: applied to Neon on 2026-12-11.

## Step 39 — Admin dashboard for the logs

- **A page served by the backend at `/admin`** (`public/admin/`): numbers, charts, most frequent
  problems, endpoints, services, and the searchable list of entries. Plain HTML/CSS/JavaScript,
  no new packages, no build step. _Alternatives:_ in the game's frontend — would ship admin
  code to every player; Grafana — ready-made, but one more thing to host, secure and learn.
- **Who may see it:** first users listed in `ADMIN_USERNAMES`; replaced the same day, see Step 40.
- **Two endpoints:** `GET /admin/logs` (entries, by page) and `GET /admin/logs/summary`
  (everything else, counted in SQL). All filters apply to both.
- **Refreshing every 10 seconds is off by default:** constant queries would keep Neon awake.
- **The dashboard's own successful requests are not saved** (level debug, like `/health`).
- **Verified:** the SQL on the real `logs` table (read-only); the page with made-up logs.

## Step 40 — Admin accounts

- **Table `admin_users` (user's idea)**, separate from `users`: an admin can't play, a player
  can't open the dashboard. Migration `0004_create_admin_users`, applied to Neon on 2026-12-11.
- **Own login:** `POST /admin/login` sets the cookie `qc_admin` (8 hours, sent only to `/admin`),
  so one browser can be logged in to the game and the dashboard at once. No renewal: simpler,
  and an admin logs in once a day. The admin is looked up on every request, so deleting the row
  ends the access at once.
- **Admins are created with a command** (`npm run admin:create`), not on a page: nobody can sign
  up as an admin.
- **Verified in the browser** on the real database: a full game between two guests (33 moves,
  checkmate), a failed login, a wrong game id, then the dashboard with the admin account.
- `ADMIN_USERNAMES` is gone.
- **New log entry `game ended`** (however it ends), with only the game id: winner, reason and
  moves are in the `games` and `moves` tables (user's choice).

## Step 41 — Native bcrypt

- **`bcrypt` replaces `bcryptjs`:** the pure-JavaScript package hashed on the thread that runs the
  games (10 hashes at once: ~3 s, games frozen for up to 1 s). The native one uses other threads:
  0.6 s, longest freeze 0.02 s. Same hash format, so existing passwords keep working.
- _Alternative:_ argon2 — newer and stronger, but every existing hash would stop working.
- **Deploying:** native code is per operating system: run `npm ci` on the server, never copy
  `node_modules` from Windows.

## Step 42 — `TRUST_PROXY` removed

- **The setting is gone** (user's choice: no code they aren't confident with). Behind nginx the logs
  show nginx's IP for every request; nothing else used it.

## Step 43 — `DB_POOL_MAX` removed

- **The pool uses `pg`'s own default, 10 connections** (user's choice): the same number as before.

## Step 44 — Same code everywhere: required settings, no NODE_ENV

User's choice: the code must not behave differently on a developer's machine; only the values
in .env differ. Before, NODE_ENV (default development) switched on a public dummy JWT_SECRET,
"any website may call", non-Secure cookies and debug logs, so forgetting it in production
would have quietly run all four.

- **Every setting is required, no defaults** (HOST, PORT, CORS_ORIGINS, DATABASE_URL, JWT_SECRET,
  ACCESS_TOKEN_TTL, REFRESH_TOKEN_TTL). Missing or blank → the server doesn't start, naming it.
  Only .env is read (.env.local is gone). _Alternative:_ keep harmless defaults (PORT 3000) —
  rejected, so production can't depend on a value nobody set.
- **NODE_ENV is gone from the code.** Tests set every variable in tests/setup-env.ts; dotenv
  never replaces a set value, so .env can't reach them.
- **CORS_ORIGINS:** a list of exact origins (checked to be scheme + host + port), no `*`. Changing
  requests and WebSocket connections need an allowed Origin; **no Origin is now refused** (before:
  allowed, for curl and future apps; user: nothing that isn't needed now). The backend's own pages
  (dashboard) stay allowed. GET needs no Origin (uptime checks).
- **Cookies always Secure** (browsers accept it on http://localhost). Safari and phones on the
  local network may not: not needed now.
- **Logs: one format (JSON), no levels to switch off.** LOG_LEVEL, LOG_FORMAT, the colored format
  and the trace/debug methods are removed. Successful /health and /admin requests are not logged
  at all (they were debug). Tests silence the console in their setup.
- **Tests:** tests/support/request.ts sends the frontend Origin with every request; new tests for
  the origin rule and the required settings. The same 26 tests still fail (old login design, not yet updated).
- The local .env had the old public dummy JWT_SECRET: replaced by a random one (local logins end).

---

## Step 45 — Review fixes: no ids to browsers, 72-byte passwords, saves at shutdown, live numbers

- **No ids are sent to browsers.** Player objects in games, "current games" and the WebSocket
  `authenticated` message are now `{ name, kind }` (`PlayerView`); `user.id` and `guestId` are
  gone from sign-up, login, `POST /guests` and `GET /me`. The frontend never used them (it knows
  its side from `yourColor`). `toGameView` lists every field instead of copying the internal
  game, so a field added later is not sent by accident. _Why:_ the public `GET /games/:id` showed
  account ids to anyone with a link. _Alternative:_ keep `playerId` and only leave out account
  ids: rejected, nothing needs either.
- **Passwords: at most 72 bytes** (bcrypt ignores the rest; 72 letters, digits or symbols,
  fewer for other alphabets). Was 200 characters, so two long passwords with the same start
  were the same password. Also applies to `admin:create`.
- **Shutdown waits for finished games still being saved** (`waitForGameSaves`, before the
  logs are saved and the database closed). Measured with a 1.5 s save: shutdown waited for it.
  A failed save is still not retried (open item).
- **One login check for players and admins** (`checkLoginPassword` in `lib/auth/password.ts`):
  same time for "no such account" and "wrong password", one `INVALID_CREDENTIALS` error.
  Players are now looked up like admins, with one query on username OR email
  (`findUserByLogin`), so the auth service no longer imports `isEmail` from the validators.
  Sign-up reuses the repository's `usernameTaken()` / `emailTaken()` errors.
- **Admin dashboard: "Right now"** (`GET /admin/live`, refreshed with the logs): games being
  played and waiting, players with a game open (users and guests; the browser connects only on
  the game page, so it is not "everyone on the site"), guests in memory, games started and
  finished since the server started. All from memory, no database query. _Alternative:_ games
  finished and sign-ups today from the database: rejected for now, the `games` table has no
  guest-vs-guest games, and sign-ups are already in the logs.
- **Comments cleaned:** outdated ones (users "JSON file", "taken from demo-framework", "under a
  millisecond" replay, "taken back" moves, fixed 15 min / 7 days), ones about possible future
  changes (switching logger or chess library, mobile apps, future CLI), and ones that repeat the
  code. `TooManyRequestsError` removed (unused; the rate limiter is parked).
- **README:** systemd needs `WorkingDirectory=` (`.env` is read from the start folder).
- `users.updated_at` was already set by Drizzle on every update (`$onUpdate`); kept for the
  profile page.
- Tests: two games-service tests now expect `{ name, kind }`. Suite unchanged otherwise: 26 old
  failures (cookie migration), 214 passing of 240.

## Step 46 — Guest play removed and shelved

**Only accounts play for now.** Everything guest-related was removed from the code, the tests
and the docs; the design of guests (one game per guest, presence, two tabs, cleanup timers)
needs more decisions, and guests will come back later as one finished enhancement instead of a
half-built module. _Alternatives:_ keep the current guests while redesigning — rejected: the
user does not want a half-designed module in the product.

**The removed pieces are kept in `_shelved/guest-module/`** (git-ignored; never committed or
pushed). `originals/` holds every changed or deleted file as it was before (same paths as in
the project), and `NOTES.md` lists what was removed and what to bring back. The frontend has its
own `_shelved/guest-module/`. ESLint and Prettier skip the folder; `tsc` and Jest only read
`src/` and `tests/`.

What changed:

- **Removed:** `POST /guests` (route, controller, `guests.service.ts`), the `qc_guest` cookie,
  guest logout, the 24-hour guest cleanup, the admin's guest numbers, `guestId` in log context,
  and `403 ACCOUNT_REQUIRED` (every caller is an account now).
- **`Player` is `{ playerId, name }`, `PlayerView` is `{ name }`**: `kind` only told guests and
  users apart. The admin's live numbers count `{ players, connections }`.
- **`GET /me` returns `{ user }`**, the same shape as sign-up and login.
- **Every finished game is saved with all its moves** (both players have accounts).
  `hasMoves` is gone from past-games summaries (it was always true).
- **Database:** migration `0005_remove_player_kind.sql` drops `games.white_kind`,
  `games.black_kind` and the `player_kind` enum. Applied on the new database (Step 48).
  `white_user_id` / `black_user_id` stay nullable: if an account is ever deleted, its games
  stay for the opponent (`ON DELETE SET NULL`).
- **Tests:** a helper `tests/support/players.ts` makes a logged-in player (an in-memory account
  and its access-token cookie, no bcrypt). The HTTP and WebSocket tests now use cookies, which
  also fixed the 26 tests broken since the cookie change (Step 35): 283 of 283 pass.

## Step 47 — Waiting games: removed when the creator is away; one cleanup every 4 hours

**A waiting game is removed when its creator has had no connection to it for 60 s**
(`CREATOR_AWAY_TIMEOUT_MS`): tab closed, page left, network lost. Before, it stayed joinable for
up to ~35 minutes after the creator had gone, and someone opening the link started a game
against nobody. _Alternatives:_ 2 minutes (more room for phones that drop the connection in
the background) — chosen: 60 s, the same as the in-game away rule.

- **How:** a new field `creatorAwayDeadline` on the game (server only; not in `GameView`, since
  nobody else sees a waiting game's presence). It is set at creation (the creator counts as away
  until their page connects), cleared when their page enters the game, set again when the last
  connection leaves (`syncPresence`, called by the WebSocket layer as for active games).
- **The game's one timer** (`gameTimers`) now also covers waiting games: it fires at the
  creator's deadline and removes the game. `getGame` checks the deadline too, so a game is never
  found a moment after its time ran out (timers can fire slightly late).
- **Joining ends the rule** (`creatorAwayDeadline` → null); from then on the in-game away rule
  applies. A rematch starts active, so it never has one.
- Nobody is told when a waiting game is removed: its creator is gone, and nobody else can enter
  a waiting game. Its link then answers `404 GAME_NOT_FOUND`.

**One cleanup, every 4 hours** (was every 5 minutes). It removes games still waiting 4 hours
after creation (`WAITING_GAME_TTL_MS`, was 30 minutes), only as a safety net: abandoned games
are removed within a minute by the rule above, and active games end by themselves (clocks and
away rules). The guest deletion will run in the same cleanup (shelved, Step 46). A creator who
keeps the page open longer than 4 hours loses the game; accepted.
_Alternatives:_ an age check on joining (refuse waiting games older than 30 minutes) — not
needed now that abandoned games go within a minute.

**Not covered yet (frontend):** the game page stays connected while waiting even when hidden
(minimised, another tab), so only closing or leaving the page counts as away. Closing the
connection while hidden is frontend work (backend first).

Checked live on port 3099 with in-memory data: never connected → removed at 60 s; connected for
75 s → kept, then removed 60 s after the page closed; a reconnect after 30 s keeps it; a join
after 30 s makes it active and it stays.

## Step 48 — New database in Singapore; IPv6 first on the home network

**The database moved to a new, empty Neon project in Singapore (`ap-southeast-1`)**, the
closest Neon region to India; the Ohio one is no longer used. All six migrations (0000–0005)
were run on it in order, so it has today's schema (no `*_kind` columns). The user ran the
migration and the checks (database and git commands are the user's from now on).
_Alternatives:_ squash the migrations into one initial file — not chosen: kept the history.

**Why the old one failed:** not the database. The home ISP drops IPv4 connections to AWS
(verified: the same IPv4 address worked over a mobile hotspot), while IPv6 works. Node also gives
each address only 250 ms by default, and Ohio was ~300 ms away.

**Local fix, outside the code:** `NODE_OPTIONS=--dns-result-order=ipv6first` in the terminal
before `npm run dev` and the `db:*` / `admin:create` commands (README, Quick start). Production on
EC2 doesn't need it, so the code stays the same everywhere.

## Step 49 — Review before the push

A full read-through of `src/`, the config files and the docs before committing Steps 35–48.

- **Tests for Step 47** (unit, fake timers): never connected → removed at 60 s; connected →
  kept however long; leaving starts the minute and coming back cancels it; reporting "away"
  again doesn't restart it; a passed deadline counts before the timer runs; joining ends the
  rule; a rematch has no away minute. 290 tests.
- **Fix:** "your current games" (`GET /me/games`) could still list a waiting game whose creator
  minute had just run out (timer not yet run); it now removes and skips it, like `getGame`.
- **Comments brought up to date:** "requires a login token" → "logged in" (cookies since Step
  35), the WebSocket close codes (TOKEN_EXPIRED), the creator-away rule in `protocol.ts`, moves
  are always saved, why `create-admin.ts` reads `ADMIN_PASSWORD` directly.
- **README:** creating an admin on the server uses `node dist/scripts/create-admin.js` (`tsx`
  is a dev dependency).
- **Removed the DEV-ONLY block** in `src/db/client.ts` (2 s per address for the database
  connection, user's call). It was added for the Ohio database (~300 ms, over Node's 250 ms per
  address). With the Singapore database and IPv6 first on the home network, the working address
  is tried first and answers well within 250 ms, so it no longer did anything. No DEV-ONLY code
  is left.
- **Shorter "game not found" text in the frontend** (user's call): "No live game with this ID."
  instead of a paragraph about rematch windows and cleanups (which also still said 30 minutes).

## Step 50 — Redundant code after the database and guest changes

A second review, done one item at a time.

- **One login check for HTTP and the WebSocket:** `authenticatePlayer(tokens)` in
  `players.service.ts` returns the player or the problem (`MISSING_TOKEN`, `TOKEN_EXPIRED`,
  `INVALID_TOKEN`), with one message per problem. `requirePlayer` turns it into a 401, the
  WebSocket into a close code (4409 for `TOKEN_EXPIRED`, 4401 otherwise). Before, both had the
  same three-way check written out (`findPlayer` + their own branches). Same behaviour.
- **Removed `NewUserRow`** (unused; the users repository has its own `NewUser`).
- **Clearer names for what a valid token says** (user's call): `claims` → `tokenUser` for the
  access token (user id + username: it is a user), and `claims` / `decodedToken` → `tokenKey`
  for the refresh token (user id + token id: it names one login row, like `RefreshTokenKey`).
  _Alternatives:_ `verifiedPayload`, `decodedToken`, `payload` — rejected as less meaningful;
  `tokenUser` for refresh tokens too — rejected: it holds no username, and `tokenUser.tokenId`
  reads like a property of the user. `createRefreshToken` now unpacks its argument in the
  parameter list, like `createAccessToken`.
- **One pattern for swappable repositories** (user's call): a getter. Callers write
  `getUsersRepository().findUserById(id)`, `getGamesRepository().statsOf(userId)`,
  `getRefreshTokensRepository().insert(…)`; tests still swap with `set…Repository`. Before,
  users and games exported one forwarding function per method (each method written three
  times: interface, Postgres object, forwarding line; a new method without its line couldn't be
  called), and refresh tokens already had a getter, named without a verb
  (`refreshTokensRepository()`). _Alternative:_ forwarding functions everywhere — callers read
  a little shorter, but it is the duplication being removed.
- **Admin accounts stay separate from players** (user's call, as in Step 40). _Alternative:_ an
  `is_admin` flag on `users` with one login — less code, but a stolen player session would also
  open the dashboard. `findAdmin(token)` remains the one admin check (`requireAdmin` uses it).
- **Admin tests** (`tests/integration/http/admin.test.ts`, 16): the admin-users repository is
  now swappable too (same getter pattern), with an in-memory version. Covered: login by
  username or email, the cookie's attributes (`HttpOnly`, `Secure`, `SameSite=Strict`,
  `Path=/admin`, 8 hours), the same 401 for a wrong password and an unknown admin, a player's
  password not working there, all three protected routes without a cookie, `/admin/live` with
  one, logout, an admin deleted after logging in, a fake or changed token, and that a player
  token is never an admin token and the reverse. Those last tests put a real admin's (or
  player's) id in the wrong kind of token, so only the token kind can refuse it: checked by
  removing the kind check, which makes them fail. 306 tests.
- **Function names start with a verb** (the project rule), for the lookups (user's call):
  `get…` for values (`getColorOf`, `getStatsOf`, `getRemainingMs`, `getClockView`,
  `getOppositeColor`, `getActiveGameOf`, `getPlayerLogFields`, `getPresentPlayers`, …),
  `create…` / `generate…` for new things (`createClock`, `generateUniqueGameId`,
  `createUsernameTakenError`, `createEmailTakenError`), `find…` for a search that may find
  nothing (`findPgError`), `build…` for SQL pieces and response shapes (`buildPlayedByCondition`,
  `buildColorOfUser`, `buildResultCondition`, `buildFiltersCondition`, `buildResponseTime`,
  `buildPastGameSummary`), `is…` for yes/no (`isOpponentPresent`). Kept: the Express middleware
  names (`notFound`, `requestContext`, `requestLogger`), the usual Express style.
- **The conversions** (data changing shape where it leaves or enters a part of the app), user's
  call after going through where each is used: `build…` for shapes sent out (`buildGameView`,
  `buildClockView`, `buildPlayerView`, `buildPublicUser`, `buildErrorResponse`,
  `buildLogDetails`), `parseTtlMs` for reading `"15m"` from `.env`, `parseChessJsColor` for
  chess.js's `'w'`/`'b'`. Also `endingAfterMove` → `getEndingAfterMove` (missed earlier).
  _Alternatives:_ keep `to…` (a common convention); one shared function for all of them —
  rejected: only two remove fields, the others compute times, regroup, parse or translate; and
  for the two that remove fields, listing the fields to KEEP means a new column (e.g. a password
  reset token) is never sent to browsers by accident, which a shared "remove these" helper would.
- **One type for "user id + token id"** (user's call): `RefreshTokenClaims` (tokens.ts) and
  `RefreshTokenKey` (refresh-tokens repository) were the same pair under two names: what a
  refresh token holds IS the key of its login row. Kept `RefreshTokenKey`, now in
  `lib/auth/tokens.ts`; the repository and the test support import it from there.
- **Removed `toAppError`:** its only caller (`convertToAppError` in the error handler) already
  returns AppErrors unchanged first, so it was one line of real work; that line
  (`new InternalError(…, { cause })`) is now in the error handler. Its unit tests went with it;
  the case they alone covered (throwing a string, a number, a plain object → generic 500) is now
  tested through the real error handler (`app.test.ts`). That showed an Express behaviour the
  unit test couldn't: a thrown `null` or `undefined` is taken as "no error" and ends as 404
  `ROUTE_NOT_FOUND`. Nothing in the app throws them, so it is only noted. 302 tests.
- **Logs: not tested for now.** The repository is pure SQL (needs a real test database); the
  saving and the dashboard's time arithmetic could get unit tests later.

## Step 51 — Log time in its own column, `logged_at`

- **The time of a log entry is a real column, `logs.logged_at`** (timestamp with time zone,
  required), with an index (`logs_logged_at_idx`); it is no longer inside the JSON (user's
  call). Every dashboard query picks a time range: Postgres now finds those rows through the
  index instead of reading the whole table and the JSON of every row. _Alternatives:_ keep the
  time only in the JSON — no index possible on it without an expression index, and every
  comparison parses text; keep it in both places — the same value twice, which can disagree.
- **Code:** the logger hands over `{ loggedAt, details }` (`LogEntry`); `LogDetails` has no
  `time` any more. The repository filters, groups and sorts on `logged_at`; the dashboard page
  reads `loggedAt`.
- **Existing rows deleted, not filled** (user's call). First plan: make the column nullable,
  copy each row's `details.time` into it with a temporary script, then make it required in a
  second migration. Dropped: new logs are written quickly enough to check anything again, so
  two migrations and a fill script weren't worth it. Done instead: a temporary script deleted
  the 74 old rows through the app's database code, then migration `0006_add_logs_logged_at`
  (required column + index) was applied; script and repository function then removed.
- **Rule: migration files are only written by drizzle-kit** (user's rule). A first attempt added
  an `UPDATE` to the generated SQL by hand; reverted. Data changes a migration needs are done by
  a temporary script before it, not by editing `drizzle/` or querying the database by hand.
- **Verified:** Neon shows the column; drizzle-kit reports no schema changes left; the running
  server saves new entries and the dashboard shows them with their times.
- **Tests for what the logger hands over for saving** (`onEntry`, user approved): every level;
  `loggedAt` equals the printed time; no time inside the JSON; `reqId` → `context.requestId`,
  `userId`/`username`/`gameId` under `context`, the rest under `data`; service `'app'` when none;
  secrets hidden and errors expanded; `\u0000` removed; a field that can't become JSON still
  leaves the message; a saved entry doesn't change when the logged object changes later. The
  saving itself (batching, database) and the dashboard maths are still untested. 310 tests.
- **`npm run db:check` removed** (user's call): `drizzle-kit check` finds clashing migration
  files, e.g. two branches each generating the same number. One person on one branch, and
  `generate` reporting "No schema changes" already confirms schema and migrations agree.
- **Note:** on PowerShell, `npm run db:generate -- --name x` loses the `--`; use
  `npx drizzle-kit generate --name=x`.

## Step 52 — Shorter code where it was written twice

- **`startGame(game, now)`** (games.service): joining and a rematch both did the same 6 steps
  (active, `startedAt`, first-move deadline, no creator-away deadline, timer, counter). One
  function, so a new step can't be added to one and forgotten in the other.
- **`findGame(gameId)`** returns `undefined` instead of throwing; `getGame` uses it and throws 404. The WebSocket layer used `try { getGame } catch { return }` twice just to ask whether a
  game still exists; it now calls `findGame`.
- **`verifyPlayerInGame`** (was `getPlayerGameOf`, user's name; the siblings follow:
  `verifyPlayerInActiveGame`, `verifyPlayerInFinishedGame`). The name says what it does: check
  the player is in the game, then return the game and their color. _Rejected names:_
  `getGameAsPlayer`, `getGameAndColor`, `getPlayerSeat`, `requirePlayerInGame`. Now exported:
  the WebSocket `enter_game` used its own copy of the same 404/403 check.
- **Database check: `pool.query('select 1')`** (db/client.ts). It borrows a connection and gives
  it back itself, which the code did by hand (`connect`, `try`, `finally release`). The pool and
  Drizzle are now created at the top of the file: `createDatabase()` was called only once.
- **`buildFieldIssues(error, wholeInputName)`** (lib/errors): turns zod's problems into
  `{ path, message }`. The HTTP error handler (`'body'`) and the WebSocket message check
  (`'message'`) each had a copy.
- **`findUser(condition)`** (users repository, user picked the name): the four lookups (by id,
  username, email, login) differ only in the condition; each is now one line. _Rejected:_
  `getUser` — it can find nothing (the project uses `find…` for that), and auth.service already
  has a `getUser` that throws 401.
- **`startSession(user, logMessage)`** (auth.service): signup and login ended with the same four
  lines (tokens, request player, log, result).
- _Left as they are:_ the explicit `switch` in `runGameAction`, the full field list in
  `buildGameView` (new fields never reach browsers by accident), the error classes, the env
  schema and the clock functions: already short and plain. 310 tests.
- **Verified on the running server** (the tests don't reach the database): startup connects
  through the new check; login and signup work through `findUser`.

## Step 53 — `HOST` setting removed

- **The server listens on all of the machine's addresses** (`server.listen(PORT)`, as in the
  user's earlier projects; user's call). `HOST` chose the address: `0.0.0.0` (all) locally,
  `127.0.0.1` (this machine only) on EC2, so only nginx could reach Node.
- **What protects port 3000 on EC2 now:** only the AWS security group, which must keep 3000
  closed (open only 80/443, and 22 for SSH). If 3000 were opened by mistake, Node would be
  reachable directly over plain http, without nginx. _Alternative:_ keep `HOST` — one line in
  `.env`, and Node refuses outside connections even if the security group is wrong.
- `.env.example`, README and the test settings updated. The real `.env` files keep working with
  a leftover `HOST=` line (unknown variables are ignored); delete it there. 309 tests (the
  "HOST missing" case went with it).

## Step 54 — A limit on live games (`MAX_LIVE_GAMES`)

- **Why:** the user sets how many games one server holds, to match the EC2 machine's size, and
  changes it in `.env` only. Required, a whole number ≥ 1, no default (same code everywhere).
- **What counts** (user's call): every game in memory — waiting, being played, and finished ones
  still in their rematch window (until it ends or a player leaves the page). _First plan:_ only
  waiting + active, with rematches skipping the check — rejected by the user: with several games
  ending at once and others creating games during the rematch minute, every accepted rematch
  would add one more over the limit (5 rematches → 5 over). Counting the finished game keeps its
  slot for the rematch, so the limit holds; the cost is a slot held up to 1 minute after a game
  ends. _Other alternative:_ check rematches too — players who just finished could lose their
  slot to someone else.
- **At the limit** (user's choices): `POST /games` → `503 TOO_MANY_LIVE_GAMES`, "Too many live
  games are being played. Wait for some time to start a new game." (503: the server is at
  capacity, not the client's fault; _alternatives_ 429, 409). A `warn` log line ("game refused:
  live game limit reached", with the count and the limit) shows on the dashboard how often it
  happens. Joining a waiting game is never refused (it creates nothing).
- **Code:** `createGame` checks `games.size` and then calls the new private `addWaitingGame`
  (the old body, unchanged); `startRematch` calls `addWaitingGame` directly. New error class
  `ServiceUnavailableError` (503).
- **A rematch removes the finished game at once** (user's call). Before, it stayed in memory
  until the players left its page (seconds), so the map briefly held both. Now `startRematch`
  calls `closeFinishedGame` right away: one last update carries `nextGameId` and
  `closed: true`, and the two never count twice. The frontend already handles that update (it
  switches to the new game on `nextGameId`, which it checks before `closed`). _Cost:_ a late
  second "Rematch" click now gets `GAME_NOT_FOUND` instead of the game unchanged; the two
  "harmless once the new game exists" lines were removed, and their test now expects 404. `/admin/live` has `maxLiveGames`; the dashboard shows
  "Live games: N of M allowed".
- **No test-only code** in the service (user's call: a `setMaxLiveGames` for tests was
  rejected). Tests use `MAX_LIVE_GAMES: '10'` from `tests/setup-env.ts` (user: 10 is enough; no
  test has more than 4 games in memory at once). Two existing tests changed: the past-games
  paging test now closes each finished game (as players leaving would) — its 21 finished games
  would otherwise hold 21 slots; the `/admin/live` shape includes `maxLiveGames`. 310 tests.
- **Verified live** (port 3099, in memory, limit 2): two games fill it; a third → 503 with the
  message and the `warn` line; joining works at the limit; cancelling frees a slot; a finished
  game holds its slot (creating → 503); a rematch at the limit starts and the finished game is
  gone at the same moment (count unchanged); creating is still refused.
- Tests for the feature itself: after the user approves.

## Step 55 — One board per live game (GitHub issue #3; replaces Step 6's replay)

- **Problem:** every `move` message replayed the whole game with chess.js before checking the
  new move (needed for repetition draws). The cost grew with game length and ran on the one
  Node thread all games share. Measured: 3.5 ms per move at 40 plies, 8.5 ms at 100, 31 ms at
  300; about 32 illegal moves a second from one player at 300 plies kept the server 100% busy.
- **Fix:** `ChessPosition` in `chess-rules.ts` (still the only file using chess.js) holds one
  chess.js board for the whole game; `position.tryMove(request)` plays the move if legal, and an
  illegal one leaves the board unchanged. Repetition and fifty-move detection use the board's own
  history. Measured after: about 0.03 ms per move at any game length.
- **Stored on the `Game`** (`game.position`), not in a separate `Map<gameId, board>` as the
  issue proposed: the board leaves memory with its game, so no exit path (cancel, creator away,
  rematch window, `clearGames`) needs its own cleanup, and none can leak. `buildGameView` lists
  its fields, so the board is never sent; saving reads named fields, so it is never saved.
- **Existing tests:** the chess-rules tests use a small helper (new board, play the history, try
  the move), so every test is unchanged. 310 tests pass.
- **Not in this step:** a per-connection message limit (issue #1). After this fix a flood of
  2,000 messages a second still costs about 6% of the CPU.
- **Tests (after approval), 315 in total.** Threefold repetition through `makeMove` and "an
  illegal first move changes nothing" were already covered. New:
  - chess-rules: a refused move (no promotion piece, impossible move) leaves the board as it
    was; the next legal move plays from the same position.
  - games service: an illegal move mid-game leaves the board as it was; two games played in
    turns don't affect each other; a rematch starts on a fresh board; an illegal move after
    300 plies takes under 2 ms (average of 50).
  - The 300-ply game comes from chess.js in the test with a fixed-seed random generator
    (mulberry32), skipping moves that end the game or promote, so every run plays the same
    game. Checked that the speed test fails with the old replay put back (145 ms per move).

## Step 56 — One shared, public test database, picked with `USE_TEST_DATABASE` (GitHub issue #45)

- **Goal:** contributors run the backend without creating a database or holding any credential.
- **Switch:** `.env` has exactly one of `USE_TEST_DATABASE=true` (the shared test database) or
  `DATABASE_URL` (production on EC2, or a contributor's own Postgres). Both, neither, or a value
  other than `true`/`false` stops the start with a message saying what to set. Only
  `config/env.ts` reads them and exposes `env.databaseUrl` and `env.databaseTarget`
  (`'test'`/`'configured'`); `DATABASE_URL` is no longer on `env`, so nothing can bypass the choice.
- **The test connection string is committed** (`src/db/test_db.config.ts`) in this public repository,
  on purpose (maintainer's call, for easy onboarding). It is safe only because:
  - the test database is a **separate Neon project**: on the free plan, storage (0.5 GB) and
    compute hours are limits per project, so using it up can't suspend production (it was a
    branch of the production project before);
  - its role `user_dev` can only `SELECT`/`INSERT`/`UPDATE`/`DELETE` rows: no `TRUNCATE`, no
    `DROP`/`ALTER` (it owns no table), no `CREATE` (no own tables to fill the storage), limited to
    10 connections, statements stop after 30 s (set up in issue #48);
  - data older than 7 days is deleted every night (issue #46).
    Accepted: anyone can read, change or delete the test data. Contributors are told to use fake
    data only.
- **On the test database:** logs are **never** saved (maintainer's requirement): `startSavingLogs()`
  returns early, so no listener, no 2 s timer and no insert exist; the console still shows every
  entry. The pool keeps at most 3 connections, closed after 10 s idle, so Neon can scale to zero.
  Production is unchanged (10 connections, 30 s, logs saved).
- **Migrations** need the owner, which `user_dev` isn't: `drizzle.config.ts` refuses
  `migrate`/`push` with `USE_TEST_DATABASE=true` and no owner URL, with a message instead of a
  Postgres permission error. New migrations reach the test database through a workflow after a
  merge to `main` (issue #46).
- **No production guard** (maintainer's call): the server doesn't detect production, so a
  `USE_TEST_DATABASE=true` on EC2 would not be refused. Instead, the startup log names the
  database and whether logs are saved, and the production checklist says to check it after each
  deploy.
- **Alternatives considered:** `APP_ENV` plus a tag on each database (issue #27, PR #28): safer
  against mix-ups, but every contributor needed a credential and two settings; replaced by this.
  A gitignored connection file shared privately: safest, but harder onboarding.
- **Tests:** every combination of the two variables; the resolved URL and target; the test URL
  uses `user_dev`, the pooler and `sslmode=verify-full`; no insert and no timer on the test
  database, saving every 2 s with `DATABASE_URL`; the pool settings per target.

## Step 57 — Nightly test-database cleanup and automatic test migrations (GitHub issue #46)

- **Cleanup:** `npm run db:cleanup-test` deletes test data older than 7 days in one transaction:
  games (moves cascade), then users (logins cascade; newer games keep their row with the player
  set to null), expired logins, logs. Admin accounts are kept. Games are deleted before users so
  an old user's old games go too, instead of only being unlinked.
- **Runs on GitHub Actions** (`test-db-cleanup.yml`, 00:00 IST = `30 18 * * *` UTC), not on EC2 or
  in the server: the production server never holds test credentials, nothing to set up on it, a
  visible history and a manual "Run workflow" button, and it works while EC2 is down. Not inside
  the server either: a test-only job would run in the production process, and twice with two
  servers.
- **Can't reach production, three ways:** the script imports the committed test URL directly and
  never `config/env.ts` (which would also need every server setting; Actions has no `.env`) or
  `DATABASE_URL`; it refuses unless `current_user` is `user_dev`; the workflow has no secret.
  A unit test reads the two source files and fails if they import the server settings or the
  server pool, or read `process.env`.
- **Cutoff from the database clock** (`now() - interval '7 days'`, constant inside the
  transaction): every table uses the same cutoff, and the runner's clock doesn't matter.
- **Dry run = the same deletes, rolled back:** exact counts, including foreign-key effects, with
  one code path instead of separate `count(*)` queries.
- **Migrations:** `user_dev` can't change the schema, so `test-db-migrate.yml` runs
  `drizzle-kit migrate` after a push to `main` that changes `drizzle/` (and on demand), with the
  owner's URL from the secret `TEST_DATABASE_OWNER_URL` in the GitHub environment
  `test-database`, limited to `main`. An environment secret, not a repository secret: pull
  request workflows can't use it.
- **Known limits:** GitHub can start scheduled runs late and pauses them after 60 days without
  repository activity (documented in docs/test-database.md); between a merge and the migration
  run, the newest code may meet the old schema for about a minute.
- **Tested:** unit tests with a fake client (order, cutoff, commit vs rollback, the role guard,
  rollback on failure, no admin table). Against the real test database: a dry run, then seeded
  rows 10 days old (a user, a game with a move, an expired login) next to newer ones; the dry
  run counted 1/1/1 and changed nothing, the real run deleted exactly those, the newer game kept
  its row with the old player set to null. The seeded rows were removed afterwards.

## Step 58 — WebSocket message and connection limits (GitHub issue #1)

- **Problem:** every WebSocket message was parsed and handled, with no limit per connection,
  player or IP (only the 16 KB size cap). One client could keep the event loop busy and get an
  `error` answer for every junk message. After Step 55 a message is cheap (about 0.03 ms), so
  this is about one client crowding out the others, not about one slow message.
- **Messages per connection: token bucket** (`websocket/message-rate-limiter.ts`). A burst of 20,
  refilled at 10 a second. Checked first in `handleMessage`, before the "not authenticated"
  check and the parsing, so junk counts too. Over the limit: the message is ignored and
  `RATE_LIMITED` is sent at most once a second (a flood must not get a flood of answers). Each
  such answer is a strike; 3 within a minute close the connection with **4429** and log one
  warning (one `logs` row per closed connection, not per message). The limiter takes the time
  as a parameter, so it can be tested exactly without test hooks.
- **Connections per player: 10** (user's choice; the issue suggested 5). One per game tab, and
  one player can be in several games. Checked in `authenticate()`, when the player is known;
  one more is closed with 4429 and logged. Counts only authenticated, open connections of that
  player; other players are unaffected.
- **Limits in `.env`, optional with defaults** (user's choice over code constants; then, before
  the push, over making them required): `WS_MESSAGES_PER_SECOND` (10), `WS_MESSAGE_BURST` (20),
  `WS_STRIKES_BEFORE_CLOSE` (3), `WS_MAX_CONNECTIONS_PER_PLAYER` (10). The only variables with a
  default in the code, an exception to the "no code defaults" rule: they are tuning values that
  rarely differ between machines, and a server whose `.env` doesn't list them still starts. A
  value that is set must still be valid. `.env.example` lists them commented out. The two fixed
  times (one warning a second, the one-minute strike window) stay in the code. Tests use the
  production values, so the existing WebSocket tests show normal play stays under them.
- **One close code, 4429, for both** (user: fine for now, can be split later).
- **Not done here:**
  - **Per-IP limit on new connections:** waits for GitHub issue #6. Express doesn't trust
    nginx's forwarded IP yet, so `req.ip` is nginx's address for everyone, and a per-IP limit
    would limit all players together.
  - **Closing sockets that send nothing valid within 10 s** (issue's point 4): connections are
    authenticated from the cookie right away and closed on failure (4401/4409), and messages
    during that check count against the message limit.
  - **The frontend** must treat 4429 as "don't reconnect" and show a message
    (QuickChess_Frontend#37). Today it reconnects with backoff on any unknown close code.
- **Checked live** (in-memory backend): 100 messages a second from one connection → two
  `RATE_LIMITED` answers a second apart, then closed with 4429 after about 2.4 s; one player's
  11th connection closed with 4429 while the first 10 stayed; after closing one, a new one was
  accepted. Both warnings appeared in the log output.
- **Tests:** unit tests for the limiter with exact times (burst, refill, cap at the burst, a
  steady 10 a second never limited, one warning a second, close on the 3rd strike, strikes
  expire after a minute, separate limiters per connection). WebSocket tests with real sockets:
  a burst of 25 → 20 handled + one `RATE_LIMITED`, then refill; 100 a second → two warnings
  about a second apart, then 4429; a player's 11th connection → 4429 while 10 stay open;
  another player unaffected, and closing a tab frees its place. Env tests: set values are read,
  missing or blank `WS_*` → the defaults, a bad value stops the start.

## Step 59 — WebSocket: re-check the session while connected, close sockets on logout (GitHub issue #2)

- **Problem:** the session cookie was checked once, when the connection opened. After that the
  connection's player was trusted for as long as it stayed open (hours): moves were accepted
  after the 15-minute access token ran out, and a socket in another tab kept working after
  logout.
- **Expiry stored per connection:** `readAccessToken` now also returns the token's expiry
  (`exp`), `authenticatePlayer` passes it on as `sessionExpiresAt`, and `authenticate()` stores
  it on the connection next to the player. HTTP ignores it (every request is checked anyway).
- **Checked on every message:** after the "not authenticated" check, before parsing. An expired
  session closes the connection with **4409** ("Access expired"); the message is not handled.
  The rate limit still comes first.
- **Error before the close (PR review):** that message first gets an `error` `TOKEN_EXPIRED`.
  Without it, a move sent in the seconds after expiry was lost silently: the page kept showing
  it as sent (it drops a pending move only on a newer error or a new move count), so after the
  reconnect it was not the player's turn on their own screen and their clock ran out. Frames
  arrive in order, so the error comes before the close. Expiry closes are logged
  (`websocket closed: access expired`), like logout closes.
- **Expiry counts from when the token was issued**, not from when the socket opened: a socket
  opened with a 14-minute-old token closes after about a minute. Harmless (written in
  `docs/websocket.md`).
- **And by the heartbeat:** the existing 10-second loop also closes expired connections, so one
  that sends nothing (waiting for the opponent) closes within 10 s of expiry.
- **Logout closes the user's sockets:** `deleteRefreshToken` returns the user id from the refresh
  token; `logout` then emits a "session ended" event (new `services/session-events.ts`, the same
  pattern as `game-events.ts`, so the auth service knows nothing about WebSockets). The
  WebSocket server closes every open connection of that user. A separate file, not a new event
  in `game-events.ts`: sessions are not game events.
- **Only when a login really ended:** the repository's `remove` reports whether it deleted a
  row, and `deleteRefreshToken` returns the user only then. A refresh token's signature stays
  valid for 7 days after its row is gone (logged out before, or replaced by a renewal), so a
  second tab logging out again would otherwise close the user's other devices' connections
  for nothing (a reconnect blip mid-game). Found while discussing one login per user (a
  separate issue), which needs the same rule.
- **4409 on logout, not 4401** (user's choice; the issue suggested 4401). Logout ends one
  device's login, but the event only knows the user, so all their connections close. With 4401
  the frontend would send every device to the login page. With 4409 each one tries to renew:
  the browser that logged out can't (cookies and row gone) and goes to login; other devices
  renew and reconnect in about a second. Closing only the logged-out device's sockets isn't
  possible: a socket doesn't know which login row it belongs to (each renewal gives the row a
  new id). No frontend change needed: it already handles 4409 and 4401.
- **The cost:** in a game, a short reconnect about every 15 minutes; the opponent briefly sees
  "disconnected" then "connected". The 1-minute disconnect rule covers it. Accepted, as the
  issue says.
- **Not done:**
  - **`reauthenticate` message** (issue's item 5, user: skip). It would keep the socket open
    after a renewal, but the new tokens are in httpOnly cookies: the browser sends cookies only
    when a connection opens, and page scripts can't read them to send them. It would need the
    tokens in the refresh response body, against the "tokens only in cookies" rule.
  - **Deleted or banned users:** no such feature exists yet. The session event is the hook it
    can use (issue #15 and later).
  - **A timer per connection closing at the exact expiry** (reviewer's optional idea). Skipped:
    a message arriving at a socket that is already closing is ignored without an error, so the
    lost-move problem would come back. The heartbeat's up-to-10-second window is when the server
    can still answer with the error. A move in flight while any close happens is a frontend fix
    (drop pending moves when the socket closes), tracked separately by the reviewer.
  - **More than one server** (issue #56): the session event exists only inside one Node
    process, so a logout would not close the user's sockets on other servers. Needs a shared
    channel (e.g. Redis pub/sub) when that lands.
- **Also:** removed the token id's length from two comments in `lib/auth/tokens.ts` (it was
  wrong: "4-character", the code makes 16).
- **Checked live** (in-memory backend, `ACCESS_TOKEN_TTL=5s`): a message after expiry → closed
  4409 "Access expired" 3 ms later; an idle socket → closed by the heartbeat at expiry; logout
  on one device → all 3 of the user's sockets (2 devices) closed 4409 "Logged out" within 6 ms,
  another user's stayed open; then renewal failed (401) on the device that logged out and
  worked (204, reconnected) on the other.
- **Tests:** unit: `readAccessToken` returns the expiry; `authenticatePlayer` passes it on;
  `logout` announces the user and leaves the other device's login working; nothing announced
  for a missing or fake token, a login already gone, a token replaced by a renewal, or a second
  logout with the same token. WebSocket tests with real sockets move
  `Date.now` forward instead of waiting 15 minutes: a message 1 minute before expiry is
  handled, one after it gets an error `TOKEN_EXPIRED` and then closes with 4409; a silent socket is closed by the heartbeat (second
  server with a 50 ms heartbeat); logout closes both devices' sockets within 1 s while another
  player's stays open; afterwards device 1 can't renew and device 2 renews and reconnects;
  logout without a cookie closes nobody.

## Open items (known gaps)

- **Production database growth** (issue #47): production `logs` and expired sessions are never
  deleted (better-auth deletes a session only when it is read again), so production storage only
  grows toward Neon's free 0.5 GB.
- **`games.rematch_of` is parked** (Step 90, user's call): nothing writes it since #177; past
  games' `rematchOf` and Insights' `rematchRate30d` still read it. Needs a design review before
  it goes (the frontend's schemas expect both fields).
- **Three `insight_snapshots` columns are written but not shown** (Step 90, user's call to keep):
  `players_in_games`, `event_loop_delay_ms`, `memory_rss_mb`, for future Insights charts.
- **Guest play is shelved** (Step 46): to be redesigned and rebuilt from `_shelved/guest-module/`.
- **Frontend bug:** a move made while disconnected is not sent, but stays on the board after
  reconnecting, until the page is reloaded (`pending` in `GamePage.tsx`).
- **No index for the log level** (Step 51, user's call to wait). A plain index on the level
  would barely help: only four values, mostly `info`, most dashboard queries count all levels
  at once, and the time index already narrows the rows. If the table grows and warnings/errors
  over long ranges get slow, first check with `EXPLAIN ANALYZE`, then add a partial index on
  `logged_at` covering only `warn`/`error`/`fatal` rows (small; works with the level still in
  the JSON). Every index also slows each log insert a little.
- **Saved logs are never deleted** and contain IP addresses (Step 38): decide how long to keep them.
- **Active games are never removed from memory** while being played (they end by themselves
  through the clocks and the absence rules). Finished games leave at once (Step 88); waiting
  ones when the creator is away for 1 minute (Step 47).
- No limit on how many games one player creates (`POST /games`). The request limit for our own
  routes exists (Step 99); which routes use it is GitHub issue #190.
- No limit on repeated draw offers: a player can offer again right after a decline (annoying
  for the opponent, harmless otherwise).
- Clock display ignores network delay (see step 5).
- A copied session cookie pair keeps passing HTTP checks for up to 5 minutes after sign-out,
  through better-auth's cookie cache (Step 80, accepted). The WebSocket reads the database.
  The same holds after an account is deleted (Step 105, accepted): an open tab can still create
  or join a game for 5 minutes. Nobody can play it (the WebSocket refuses the cookie), it ends
  on its timers, and it is saved as "Deleted player" (or not at all against the computer).
- **Account deletion** (Step 105): no confirmation email until transactional emails exist
  (GitHub issue #134); a deleted player's public games against people stay public (to be
  discussed: GitHub issue #212); a game created during the deletion request or with a copied
  cookie in the 5-minute cache (GitHub issue #215, parked); no password asked (`freshAge: 0`, for the reviewer to keep or
  change); data export is GitHub issue #213. Logs about the account are kept until the log
  retention (GitHub issue #47); retention under India's DPDP Rules is still open (#17,
  decision 2).
- No "sign out everywhere" yet: a stolen session works until it is signed out or unused for
  7 days (Step 80; better-auth's `revoke-sessions`, GitHub issue #15). Signing in on another
  device does end it (one device per account).
- Sign-in attempts are limited per IP address only (Step 96, GitHub issue #5): someone using
  many addresses can keep guessing one account's password. A per-account limit is GitHub issue
  #191.
- **Saving runs in the background**: in the few milliseconds between a game ending and its row
  being written, it is in neither memory nor the database (Step 88: a finished game leaves memory
  at once). "View board" clicked in that moment gets `404`; the page says "Game not found. Try
  refreshing the page." Not seen in practice.
- Past games are sorted by `ended_at` with no index on it; fine for now. With many games per
  account, add indexes on (`white_user_id`, `ended_at`) and (`black_user_id`, `ended_at`).
- **Neon's `sslmode=require`**: `pg` warns that its next major version will weaken it; use
  `sslmode=verify-full` (same as today's behaviour). `.env.example` shows that.
- A finished game whose save failed (database unreachable at that moment) is only logged, not
  retried.
- **The SQL is not tested** (tests run without a database; Step 19 covers the rules through
  the in-memory stand-in). Needs a separate test database (a Neon branch or Postgres in
  Docker) and a decision on how to run it.

## Step 60 — Refresh token id is 16 characters (corrects Step 36)

- **The refresh-token id is a 16-character random id**
  (`TOKEN_ID_LENGTH` in `services/refresh-tokens.service.ts`), not
  the 4-character id recorded in Step 36. Step 36 remains above as
  the original design record; this step supersedes that length in
  current behavior.
- **History and current length:** the change to 16 characters came
  in commit `efbb980`; no reason was recorded at the time. Sixteen
  characters make an id practically impossible to guess or collide,
  and the signed token protects it either way.
- **Decision-log correction only:** no runtime code, schema, or
  behavior change. This step updates the log for #88; the stale
  comment wording in `src/lib/auth/tokens.ts` is handled by #84.

## Step 61 — One WebSocket connection per game: `/ws/games/<id>`, closed when the game ends (GitHub issue #86, part of #85)

- **Problem:** a connection opened at `/ws`, waited for `authenticated`, then sent `enter_game`
  with the game id, and every action repeated the game id. That allowed states the product never
  needs: a socket in no game, a socket switching games, an action on a game the socket never
  entered (with its own special case to still send the result). And when a game left memory the
  sockets stayed open: after the rematch window, a cancel, or the 4-hour cleanup (where a
  connected creator's socket stayed in the room of a deleted game).
- **One connection = one seat in one game.** The browser connects to `/ws/games/<gameId>`. The
  id is read once, when the connection opens, and kept on the connection (`Connection.gameId` is
  now required). Actions carry no game id; the server uses the connection's. `enter_game` is
  gone (an old client gets `INVALID_MESSAGE`); a leftover `gameId` field is ignored (zod drops
  unknown keys). Replaces Step 3's `/ws` + `enter_game` and Step 32's `enter_game` error.
- **Connect order** (`connectToGame`, was `authenticate`): the session (4401 / 4409), then the
  seat (`verifyPlayerInGame` → **4404** no such game, **4403** not a player), then the
  per-player limit (4429), then `authenticated` → into the room → `game_state` →
  `opponent_presence`, with no client message.
- **URL checked before the upgrade:** after the origin (403), anything but
  `/ws/games/<well-formed id>` gets **HTTP 404**, no connection (the `ws` library's exact `path`
  option is gone; `verifyClient` reads the URL). _Why 404 only for the URL's form, and 4404 for an
  unknown game after the session:_ a 404 at the upgrade would tell anyone, logged in or not,
  which game ids exist.
- **Closed with 4000 "Game ended" when the game leaves memory**, after its last `game_state`.
  New event `game-removed` in `game-events.ts` (`emitGameRemoved` / `onGameRemoved`), emitted in
  the service's two removal points: `removeWaitingGame` (cancel, creator away, 4-hour cleanup)
  and `closeFinishedGame` (rematch window over, a player left, rematch accepted), after its last
  update. _Alternative:_ the WebSocket layer infers removal from the last update — skipped: the
  waiting-game removals send no update, so they would be missed. One event at the source can't
  miss a path.
- **Rematch:** both old sockets get the last `game_state` with `rematch.nextGameId`, then 4000;
  the pages connect to the new id. (The issue says both players' disconnect countdowns start at
  once; they don't. The new game emits nothing when created, so nothing starts until the first
  player connects, and then only the other player gets the 1-minute countdown, as before.)
- **4000, not 4410** (user's choice): the code the issue and the frontend issue (#44) specify.
- **Rooms simplified:** `GameRooms.enter` no longer switches rooms; `leave` reports whether the
  connection was in the room, so a connection refused while connecting changes nothing.
- **Log lines** about a connection now carry its `gameId` from the first one
  (`getConnectionLogFields`).
- **Breaking change:** the frontend must change with it (QuickChess_Frontend#44, user's choice:
  done right after this, shipped together). Open old tabs get 404 until reloaded.
- **nginx (production):** its config isn't in this repo. The WebSocket `location` must match
  `/ws/games/...` as a prefix (e.g. `location /ws/` or `location /`), not `location = /ws`.
  Check on EC2 before deploying.
- **Not done:** matchmaking (#66), spectators, live games surviving a restart (#4, #53–55),
  several servers (#56–57): as the issue lists.
- **Checked live** (in-memory backend on a spare port, real sockets): `/ws`, `/ws/games`,
  malformed ids and other paths → HTTP 404; bad origin → 403; no cookie → 4401; unknown game →
  4404; another player's game → 4403. Creator connects and gets `authenticated`, `game_state`,
  `opponent_presence` without sending anything; moves without `gameId` work; an old-style
  `gameId` is ignored; `enter_game` → `INVALID_MESSAGE`. Resign → rematch accepted → both old
  sockets get `nextGameId` then 4000; the old id then gives 4404; the new game plays normally.
  A player leaving a finished game → the other gets the closed state then 4000. DELETE cancel,
  the 4-hour cleanup and the rematch-window end → 4000 after the last state.
- **Tests:** the WebSocket tests (real sockets) now connect to `/ws/games/<id>` and send no game
  id; helpers `enterGame` and `connectToOwnGame`. New: connecting with no message (waiting game,
  and a second tab on a finished game); HTTP 404 for `/ws`, `/ws/games`, `/ws/games/`, short or
  malformed ids, extra path parts and other paths; 403 for a bad origin; 4401 before the game is
  looked up; 4404 for an unknown or cancelled game; 4403 with nothing sent for someone else's
  game; `enter_game` → `INVALID_MESSAGE`; a leftover `gameId` (of another game) is ignored.
  4000 after the last state for: an accepted rematch (both old sockets), a player leaving a
  finished game, a game ending while a player is away, the rematch window ending, DELETE cancel,
  the 4-hour cleanup; another game's removal closes nothing else. Rematch reconnect: colors
  swapped, the first to connect sees only the opponent's countdown, it clears when they connect,
  moves work; the old id → 4404. Unit: the `game-removed` event fires for cancel, creator away,
  the 4-hour cleanup (only the removed game), the rematch window, `closeFinishedGame` and a
  rematch, always after the last update, and not for games that stay in memory; `GameRooms`
  (own room per game, second tab, leaving without entering or twice reports false).

## Step 62 — Token login for the mobile apps, and WebSocket tickets (GitHub issue #99, part of #98)

- **Problem:** the Android app (frontend #70) bundles the web build and runs it on
  `https://localhost`. That page is a different site from the API, so the API's cookies
  (`SameSite=Lax`) are never sent, and a third-party cookie would be blocked anyway. The app
  needs a login that works without cookies, for HTTP and the WebSocket.
- **Apps say who they are:** `X-QuickChess-Client: android/<version>`. With it, signup, login
  and refresh answer with `{ tokens: { accessToken, refreshToken, accessTokenExpiresAt } }` and
  set no cookie; refresh and logout take `{ refreshToken }` in the body. Same JWTs, same
  `refresh_tokens` rows and rotation as the website: one login system, two ways to carry it.
  The version is parsed now so that #100 (minimum app version) can use it.
- **Bearer auth in `requirePlayer`:** `Authorization: Bearer <access token>`. Without a refresh
  cookie to tell "expired" from "fake", `checkAccessToken` asks jose why (`JWTExpired` is only
  raised after the signature checked out): expired → `401 TOKEN_EXPIRED` (renew), anything else
  → `401 INVALID_TOKEN`. A cookie and a bearer token together → `400 MULTIPLE_CREDENTIALS`:
  no real client sends both, and picking one would hide a bug.
- **CORS:** `APP_ORIGINS` (default `https://localhost`, so production needs no change) is
  allowed **without credentials**: the app can never make the browser attach cookies. The
  website keeps `credentials: true`. _Why a separate list:_ putting `https://localhost` in
  `CORS_ORIGINS` would let any local web server on a player's machine use their cookie session.
- **CSRF:** a POST/DELETE with the client header and **no** session cookie skips the origin
  check. CSRF abuses the cookies a browser attaches on its own; without cookies there is nothing
  to abuse, and a custom header from another site needs a CORS preflight first. With a cookie,
  the origin check applies as before (tested: the header alone doesn't lift it).
- **WebSocket tickets** instead of a token in the URL (a URL ends up in proxy and access logs,
  and the access token lives 15 minutes): `POST /ws-tickets { gameId }` → a random 128-bit
  ticket for that player and game, single-use, 30 s, in memory (a restart forgets them; the app
  asks again). Then `/ws/games/<id>?ticket=`. A ticket replaces the cookie; a bad one → `4401`.
  The connection keeps the access token's expiry from when the ticket was issued, so it closes
  with `4409` at the same time a cookie connection would. Limits per player: 20 unused tickets,
  30 requests a minute (`429 RATE_LIMITED`, new `TooManyRequestsError`). The app origin
  without a ticket is refused before the upgrade (HTTP 403), even with a cookie.
- **Tests:** HTTP (`tests/integration/http/app-clients.test.ts`): token signup/login/refresh/
  logout with no cookies, rotation, bad client header, bearer valid/expired/fake/malformed,
  both credentials, CSRF with and without cookies, CORS preflights for app/site/other origins,
  tickets (shape, 30 s, 401/403/404/400, 429). WebSocket (`ws-tickets.test.ts`, real server):
  connect with a ticket, single use, wrong game and made-up tickets, app origin without a
  ticket, a bad ticket beside a good cookie, websites unchanged. Unit: the ticket service
  (expiry, wrong game burns the ticket, limits), the header parsers, `APP_ORIGINS`.

## Step 63 — Minimum app version: 426 UPGRADE_REQUIRED and close code 4426 (GitHub issue #100, part of #98)

- **Problem:** an installed app keeps its code until the user updates it. A breaking API change
  (like #86's WebSocket URL) would leave old apps broken with confusing errors.
- **`MIN_ANDROID_VERSION`** (optional, `x.y.z` = the native `versionName`): an app request
  below it (`X-QuickChess-Client`, parsed since Step 62) → `426 UPGRADE_REQUIRED` with
  `details: { minVersion, downloadUrl }` (`ANDROID_DOWNLOAD_URL`, default the latest GitHub
  release APK). Checked by `checkAppVersion` right after CORS and CSRF, before any route, so it
  also covers login. Not checked: `/app/version` and `/health`. Websites are never affected.
- **WebSocket:** the version comes in the `client` query (a socket can't carry custom
  headers). Too old → the socket is accepted, then closed with **4426** (reason: the minimum):
  _why not refuse before the upgrade:_ browsers hide the HTTP status of a failed upgrade, so the
  app couldn't tell "update" from "network error". A bad `client` value → HTTP 400.
- **`GET /app/version`** (public): `{ android: { minVersion, latestUrl } }` for a check before login.
- **Comparison:** number by number (`1.10.0` > `1.9.0`); a build suffix (`-debug`) is ignored.
- **Order of operations** (production checklist): release the APK, then raise the minimum, then
  deploy the breaking change.
- **Tests:** HTTP below/equal/above (1.8.9, 1.9.0, 1.10.0, 2.0.0), login before auth, debug
  suffix, websites, `/app/version`, `/health`; WebSocket 4426, equal/newer connect, bad
  `client` → 400, websites; unit: `compareVersions`, `findRequiredUpgrade`, env parsing. The
  tests run with `MIN_ANDROID_VERSION=1.9.0` (setup-env).

## Step 64 — Insights: how QuickChess is doing, for every logged-in player (GitHub issue #106)

- **Who sees it:** every logged-in player, all of it, including server details (the user's
  choice: "for now everyone can see all details; I will add admin accounts later"). Version,
  commit, Node and memory help someone probing the server a little, so moving `server` behind an
  admin login later is a small change in the controller. Nothing personal is ever sent: counts,
  shares and timings only, and a test checks that names and ids don't appear.
- **Live numbers in memory, history in a table:** per-request work is a few counter updates
  (`live-metrics.ts`), never a query. A 5-minute snapshot table (`insight_snapshots`, 30 days,
  pruned by the server itself) keeps the history of the numbers that only exist in memory. On the
  shared test database the snapshots stay in memory: it is public and shared by every
  contributor's server. _Alternative:_ reading `logs` for response times (not saved on the test
  database, heavier queries, and logs are kept for other reasons).
- **Totals from the existing tables,** with two new indexes (`users.created_at`,
  `games.started_at`): every query except the account total is bounded to the last 30 days (or
  the range asked for). _Alternative:_ counters kept up to date on every sign-up and game (more
  code in hot paths, and they drift).
- **"Online now"** = a game open (WebSocket) or any API call in the last 5 minutes. Clients:
  `X-QuickChess-Client` (Android app), a new `X-QuickChess-Surface: home-screen` header for the
  Home Screen app, otherwise the website. Android versions are counted per player seen in 7
  days, in memory, never stored.
- **Cached and limited:** the summary is computed at most every 10 s and the trends every 60 s
  per range, shared by concurrent callers (a failed computation isn't kept). 30 requests a
  minute per player (`limitPerPlayer`); the API-wide limits stay issue #5.
- **Viewer's clock:** `utcOffset` makes hours and days start on the viewer's clock (like the
  admin logs), so the 30-day chart and the busiest-hours heatmap are right in India.
- **Tests:** unit (metrics windows and percentiles, the service with in-memory repositories:
  online union, totals, cache, failures, trends steps/offset/previous/heatmap/averaging,
  snapshots and pruning, client kinds) and HTTP (login, shape, no personal data, Home Screen
  counting, 429, ranges and validation). The SQL was checked read-only on the test database.

## Step 65 — Dependency overrides for the Dependabot alerts (GitHub issue #108, part of #78)

- **npm `overrides`** for six alerts in development tools that no upstream release has fixed
  yet: `glob` ^14.0.6 (jest 30.5.2 wants 13), `minimatch` ^11.0.10 (eslint, jest, test-exclude
  8 wants 10), and esbuild ^0.25.0 for `@esbuild-kit/core-utils` only (drizzle-kit 0.31.11 still
  ships it with esbuild 0.18; the dev-server issue it fixes). Nothing here runs in production.
- **Checked on the new majors:** lint, typecheck, all tests, coverage (test-exclude and glob),
  the build and `drizzle-kit generate`. `npm audit`: 0 vulnerabilities.
- **Remove each override** once jest, test-exclude and drizzle-kit require the fixed versions
  themselves (`npm ls glob minimatch esbuild`); a stale override can hide a later conflict.

## Step 66 — The test database keeps the end-to-end test accounts (GitHub issue #110)

- **Why:** the Playwright suite (QuickChess_E2E) logs in with two permanent accounts on the
  shared test database, and the nightly cleanup deleted every account older than 7 days.
- **Rule:** usernames starting with `e2e_` are kept (`not like 'e2e\_%' escape '\'`: exactly the
  prefix, checked on Postgres). Their games older than 7 days and their expired logins are still
  deleted, so the database doesn't grow. _Alternative:_ a list of exact usernames (a cleanup
  change for every new test account) or new accounts on every run (not the one-time users the
  suite was asked to use).
- **Risk:** the test database is public, so anyone could sign up an `e2e_…` account there and
  keep it. It is fake data only, by the database's own rules; a username like that is harmless.

## Step 67 — The cleanup deletes the end-to-end test accounts again (GitHub issue #117)

- **Replaces step 66.** The `e2e_` exemption is gone: every account older than 7 days is deleted,
  the end-to-end suite's included, as before (the user's choice).
- **Why it is safe:** the suite logs in before every run and signs the account up again when the
  login fails, with the same secret passwords (QuickChess_E2E, its global setup). Concurrent runs
  that both recreate an account retry the login instead of failing.
- **Gain:** one rule for all test data, and nothing on the public test database lives forever.

## Step 68 — Test and coverage reports on every PR and on GitHub Pages (GitHub issue #121)

- **`npm run test:coverage`** writes `reports/`: coverage (html + json-summary), an HTML report of
  every test (jest-html-reporters), and `scripts/test-reports.mjs`'s summary and landing page
  (the same script as the frontend's). Generated even when tests fail.
- **Visible everywhere, gated nowhere** (the user's choice): the Unit tests check shows the totals
  and least-covered files in its job summary and attaches the reports; `main` publishes them to
  GitHub Pages. A pull request fails only when a test fails.

## Step 69 — The repositories are tested on a real Postgres in the test process (GitHub issue #119)

- **PGlite** (Postgres compiled to WebAssembly, Apache-2.0) runs inside Jest: every migration in
  `drizzle/` is applied (about 1.5 s per test file), and each repository's real SQL runs against
  it, with no network, no shared database and nothing to install. _Alternatives:_ the shared test
  database (network, shared state, parallel PRs collide), Docker Postgres in CI (not on every
  contributor's machine), mocking Drizzle (tests the mock, not the SQL).
- **`useDatabaseForTests`** in `db/client.ts` points `getDb()` at it, and each repository's
  Postgres implementation is exported for its own tests (`tests/db/`). All other tests keep the
  in-memory repositories.
- Covered: unique constraints → 409 codes, concurrent sign-ups and token renewals, the
  all-or-nothing game save and the dropped rematch link, filters and paging, stats, the Insights
  totals and time-zone buckets (India, New York), snapshots, and the logs dashboard queries.

## Step 70 — Automatic deploys to EC2 with pm2 on every merge to main (GitHub issue #116)

- **The same shape as AthletiQ_Backend's deploy**, which already works: after **Main build**
  passes, a workflow SSHes into the server, checks out the commit and runs `scripts/deploy.sh`
  there. _Alternatives:_ uploading a build artifact into release folders (more moving parts on
  the server), Docker (QuickChess already runs under pm2), AWS CodeDeploy (an agent and IAM setup
  for one server).
- **No approval step before a deploy**: merging to `main` already needs a code reviewer's
  approval and every check passing, so a merge deploys at once. The `production` environment only
  holds the secrets and limits deploys to `main`. _Alternative:_ required reviewers on the
  environment (a second click per merge, and merged code could sit undeployed). Cost: a deploy
  ends live games whenever a merge lands.
- **The existing pm2 process `chess-api` is kept**: deploys only `pm2 reload` it with
  `--update-env` (to pass `GIT_COMMIT`). Nothing on the server is recreated.
- **Rollback by rebuild in the same folder**: the last healthy commit is in `.deployed-commit`;
  if `/health/ready` fails, the script checks it out, rebuilds and reloads (1–3 minutes). A failed
  build or migration never reloads. Migrations aren't undone, so they must stay backward compatible.
- **Build on the server with `npm ci`**: it installs TypeScript and drizzle-kit, so
  `npm run db:migrate` works as it does by hand.
- **SSH port 22 open to the internet, key login only**: GitHub's runners have changing IPs; the
  Actions key is separate from the maintainers' keys, so it can be revoked alone.
- **The server pulls over HTTPS with no key**: the repository is public, and the organization
  blocks deploy keys. If it ever goes private, the server needs read access again (deploy keys
  enabled by an owner, or the workflow sending the code itself).
- **Started on `push`, with its own Build job** (GitHub issue #128): the first version started
  after **Main build** (`workflow_run`), but the Quick-Chess organization doesn't allow that event
  to start workflows (`startup_failure`, no jobs). The deploy workflow now type-checks and builds
  the commit itself and deploys only if that passes. Main build still runs too (about a minute of
  duplicate CI). _Alternative:_ a deploy job inside Main build (no duplicate build, but deploys
  wouldn't show as their own workflow).

## Step 71 — better-auth foundation: its tables, bcrypt kept, served at `/api/auth` (GitHub issue #130, epic #138)

The first step of moving all sign-in to better-auth. It runs **next to** the old `/auth`; nothing
in the app switches over until #131.

- **One instance in `src/auth/auth.ts`, served at `/api/auth/*`** (`toNodeHandler`, Express 5's
  `/api/auth/*splat`). It sits after CORS, the CSRF check and the app version check like every
  route. Its bodies are parsed just before it, with the usual 100 kB limit (review fix below).
  `createAuth(db, settings)` builds it; the app's instance is `auth`, and tests pass their own to
  `createApp`.
- **Agreed in the epic's handover, unchanged:** bcrypt (12 rounds, through `lib/auth/password.ts`,
  still the only file that knows bcrypt), UUID ids (`generateId: 'uuid'`; `games` refers to them),
  the admin plugin later (#133), Resend (#134), the bearer plugin for the app (#132). Even with the
  old data going (below), bcrypt stays: the native package hashes off the main thread, and
  better-auth's default (scrypt, pure JavaScript) would stall live games the way `bcryptjs` did
  (Step 41).
- **Schema** (shaped from better-auth's own Drizzle generator, run on the installed package, then
  adjusted to this project's conventions: `timestamptz`, snake_case index names, no Drizzle v1
  relations):
  - `users` is its `user` model: `name`, `email_verified`, `image`, `display_username` added.
    `name` has a default `''` because the column is added to tables that already have rows (the
    shared test database, a contributor's own); a `NOT NULL` column without one would fail there.
    Sign-up sets it to the username.
  - `users.password_hash` becomes **nullable**: better-auth keeps the password in `accounts` and
    leaves it empty, and the old login still needs the column until #131. The old login treats an
    empty one as a wrong password (checked against the dummy hash). Dropped in #137.
  - New: `accounts` (one `credential` row per password user, with the bcrypt hash), `sessions`,
    `verifications`. Table names stay plural (`usePlural`). Sign-ups run in a transaction.
  - The migration only adds, so the version before it keeps working after it (deploys migrate
    before reloading, and a rollback doesn't undo a migration: Step 70).
- **Existing users are not moved; the data is deleted at the switch-over (#131).** The issue planned
  a migration copying each bcrypt hash into `accounts`. Production has two accounts that can sign up
  again, and keeping old data would complicate the following tasks. Deleting at #130 would not be
  enough: until #131 the old `/auth/signup` still creates users without a `credential` row.
  _Alternatives:_ a hand-written SQL migration (against the rule that `drizzle/` is only generated),
  or a re-runnable copy script run at both deploys.
- **Sign-up is off until #131** (`disableSignUp`): otherwise anyone could create accounts the
  current app can't log into. Signing in works, for the accounts that have a `credential` row.
- **Usernames keep today's rules** through the username plugin's options: 3–30 visible ASCII
  characters, not an email, compared trimmed and lowercase. Its default (`a-z 0-9 _ .`) would
  refuse names such as `dan-1`, also at sign-in.
- **Reserved usernames** at sign-up (`RESERVED_USERNAMES`, a list of regexes): names starting
  with `guest`, `admin`, `root`…; `anon`/`anonymous`; `system`, `support`, `staff`…; anything with
  `quickchess`; `null`, `me`…; app paths (`api`, `lobby`, `settings`…). So nobody can pass as staff
  or the system, and names stay free for guest play. **Players only:** the check is in
  `playerSignupSchema`, used by a before-hook on `/sign-up/email`, not in the plugin's validator
  (which also runs when an admin creates a user) nor in `signupSchema` (which the admin script
  uses). The old `/auth/signup` is unchanged.
- **72 bytes, not 72 characters:** bcrypt ignores everything after 72 bytes, and better-auth's
  `maxPasswordLength` counts characters, so a 40-character Hindi password (120 bytes) would be cut
  to 24 characters without anyone knowing. The same before-hook refuses it on sign-up and sign-in
  (`400 PASSWORD_TOO_LONG`), as `/auth` does. In the hook, not in `hash()`: an error there would
  reach the user as a 500.
- **Everything passed in explicitly**, nothing from defaults that depend on the environment:
  secret and URL from `config/env.ts` (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, both required),
  trusted origins = `CORS_ORIGINS` only (review fix below), its rate limit **off** until #5 (its default
  turns on with `NODE_ENV`, and it needs the real client IP behind nginx), telemetry off, and its
  log messages go through `logger` (service `auth`).
- **Not done here:** the switch-over (#131: sessions for HTTP and WebSocket, turning sign-up on,
  deleting the data), the app's bearer tokens (#132), admins (#133). Two things for later: the
  frontend's dev proxy strips `/api`, so locally `/api/auth` reaches the backend as `/auth` (the
  web client, FE #123, must handle it); and the nightly test-database cleanup doesn't touch
  `sessions` or `verifications` yet (nothing writes them before #131).
- **Before merging:** add `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` to the server's `.env` (the
  new version doesn't start without them).
- **Checked live:** the app on PGlite over HTTP (both sign-ins, sign-up on and off, every rule
  above), then on the shared test database after migrating it: the old sign-up and login work,
  `/api/auth` reads `accounts`, sign-up is refused.
- **Tests:** `tests/db/better-auth.test.ts` (PGlite, through `createApp`): sign-up writes the user
  (trimmed, lowercase, name = username, no `password_hash`), a bcrypt `credential` account and a
  session; sign-up off; reserved names, the `/auth/signup` rules and taken names refused with
  nothing written; sign-in by username (any case, with symbols) and email; wrong and unknown give
  the same 401; an old-style user can't sign in here; get-session and sign-out; 72 bytes on
  sign-up and sign-in; the CSRF check; JSON routes after the mount. Unit tests: every reserved
  pattern and near-misses (`anonymousfan`, `teammate`, `chessadmin`), the admin script's rules
  still accept them, the username format, bytes vs characters, `verifyPassword`, the old login
  without a hash, and the two settings.

### Step 71, part 2 — fixes from the PR review (PR #140)

The review checked every route better-auth serves, not only the ones the app calls. All seven
points were right; six are fixed here.

- **`/update-user` is switched off** (`disabledPaths`, 404 before any of its code runs). It let a
  signed-in player rename to a reserved name (our check ran on sign-up only) and set any
  `displayUsername` or `image`. Nothing in QuickChess renames players, so the route goes rather
  than getting rules nobody uses; a rename feature turns it back on with them. _Not taken:_ the
  reserved check in the plugin's `usernameValidator`, as the review suggested: that validator also
  runs on `/sign-in/username`, so admins with reserved names (#133) couldn't sign in. _Nor:_ rules
  in the hook for `/update-user` (reserved names, refusing `displayUsername`/`image`/`name`).
- **Sign-up sets `displayUsername` to the username and drops `image`**, whatever is sent: until
  now `{ displayUsername: 'Admin (official)' }` was stored as sent.
- **72 bytes on every route that takes a password:** also `/change-password`, `/reset-password`
  and `/verify-password`, on `password`, `newPassword` and `currentPassword`.
- **A 100 kB body limit on `/api/auth`:** `toNodeHandler` sets none, so any size was read.
  `express.json` and `express.urlencoded` (the only body types better-auth accepts; others get its
  415 without being read) now run on `/api/auth` before it, so a bigger body gets our
  `413 PAYLOAD_TOO_LARGE`; better-auth reads the parsed body. _Not taken:_ its own
  `bodySizeLimit`: it ends in a 500, not a 413.
- **Trusted origins = the website only (`CORS_ORIGINS`).** With `APP_ORIGINS` too, a request from
  the app's page with the app header and a better-auth cookie passed our CSRF check (it looks for
  the `qc_*` cookies only) and better-auth's. The apps never use cookies; they get the bearer
  plugin in #132.
- **Its origin check is on everywhere** (`disableOriginCheck: false`). Found while testing the
  previous point: better-auth turns that check off when `NODE_ENV` is `test`, so the tests ran
  without it while production runs with it.
- **better-auth's log arguments are redacted** (`src/auth/log-context.ts`): the logger redacts
  top-level fields only, and the arguments were nested under `args`. Now the first Error becomes
  `err`, plain objects are spread to the top level, the rest stays under `args`. Values nested
  deeper than one object are still not redacted (the logger's documented limit).
- **Not done: a sign-in rate limit** (point 7). Off until #5, as decided for #130; the old
  `/auth/login` has the same gap, so it is no regression. Noted on #5.
- **Tests:** in `better-auth.test.ts`: `displayUsername`/`image` at sign-up; 72 bytes on change
  (new and current), reset and verify password, and a valid change still works; `/update-user` →
  404 with nothing changed; a 200 kB body → 413; form bodies still work; the app's origin with a
  session cookie → 403 `INVALID_ORIGIN` and the session stays. Unit: `buildLogContext`, and a token
  and hash in an argument come out redacted.

## Step 72 — Deploys end live games, accepted until they survive restarts (GitHub issue #143)

- **A deploy doesn't wait for games in progress.** Every merge to `main` reloads `chess-api` at
  once, and the games in memory end (players see the connection close; finished games are already
  in the database). Decided by the maintainer on 22 Dec 2026, after an audit raised it.
  _Alternatives:_ a drain step (refuse new games with 503, wait up to ~15 minutes for live games
  to finish, then reload), or a warning to players before the restart. Both make deploys slower or
  more complex for a problem that #4 (phase A, #53–#55) solves properly.
- **End-to-end is now a required check** on `main` (all 10 checks), in this repository and the
  frontend: it passed on every recent pull request once the better-auth settings were added to
  the suite (Quick-Chess/QuickChess_E2E#12).

## Step 73 — The Android app's version also comes from its User-Agent (GitHub issue #145, frontend epic #135)

The Android app moves to the website's cookies (frontend #135): its page will run on
`https://chess.quadtekk.in`, the same site as the API, so the API's `SameSite=Lax` cookies are
first-party in the WebView. It then sends no custom header, but the server still needs its
version for the minimum app version (426 / 4426, #100) and Insights.

- **The User-Agent, not a new header.** The native app appends `QuickChessAndroid/<versionName>`
  to the WebView's User-Agent. Browsers send it on every request **and on WebSocket upgrades**
  (custom headers can't go there, which is why token-based apps needed `?client=`), it needs no
  CORS preflight, and it is the APK's version (live updates change the web code, not the native
  level the minimum is about).
- **Only for the version.** A User-Agent is easy to fake; faking it changes only the version check
  and Insights, neither a security check. What makes a request a token request (tokens in the
  login answer, the origin exemption, bearer auth) still looks only at `X-QuickChess-Client` and
  `Authorization`. A request known by its User-Agent is an ordinary cookie request.
- **Additive.** The header (and `?client=` on sockets) wins when present, so today's token-based
  apps keep working until frontend #137 raises `MIN_ANDROID_VERSION` past them. Then better-auth
  #131 removes the token path (tickets, bearer, `APP_ORIGINS`, the header).
- **Parsing:** `QuickChessAndroid/x.y.z` as its own word (an optional `-debug`-style suffix is
  ignored), User-Agents over 1 kB ignored, never an error: a browser's User-Agent isn't ours to
  refuse.

## Step 74 — The bot's engine: Stockfish processes behind an `Engine` interface (GitHub issue #59, epic #16)

- **Child processes of `chess-api`, not a separate service.** Stockfish runs on the same EC2
  machine (decided in #16), spawned with `shell: false` and spoken to over UCI on stdin/stdout:
  no port, no network. Everything goes through the `Engine` interface (`engine/index.ts`), so
  moving engines to their own server later is a new implementation of it, not a rewrite.
- **Never blocks the event loop.** All I/O is streams and promises; a test keeps timers firing
  during a slow search. Each process runs with `Threads 1` at a lower OS priority, so human games
  go first. The pool starts processes lazily: a server with no bot games starts none.
- **Nothing user-supplied reaches stdin.** `buildSearchCommands` checks the FEN (chess.js), every
  move's format **and** legality, and every limit before a single byte is written. A FEN or move
  carrying a newline is refused. Engine output is read line by line with a 4 KB cap and strict
  patterns; an illegal or `(none)` best move is a failure, never a move.
- **Deadlines:** movetime + 500 ms without an answer → `stop`; 500 ms later → `SIGKILL` and a new
  process. An abort (resign, takeback, game over) sends `stop` and discards the answer.
  `ucinewgame` is sent when a process moves to a different game (`gameId` on the request, compared
  only).
- **Queue:** two priorities, bot moves before hints (#142), FIFO within each; waiting longer than
  `BOT_QUEUE_TIMEOUT_MS` → `EngineBusyError` (`ENGINE_BUSY`). Think time is capped at
  `BOT_MAX_MOVETIME_MS`.
- **Crash loop:** a dead process is replaced on the next request (status `degraded` for a minute);
  more than 3 restarts in a minute → `unavailable` for a minute and queued requests fail, instead
  of spawning in a loop.
- **Shutdown:** `stopEngine()` runs alongside the game saves: queued requests fail, every process
  gets `quit` and is killed if still there after 500 ms; a process still in its handshake is
  stopped too. No orphans.
- **The fake engine** (`BOT_ENGINE=fake`) plays the first legal move, or a scripted one, and can
  simulate a delay, a crash or a hang. _Deviation from the issue:_ it is refused unless
  `USE_TEST_DATABASE=true`, rather than when `NODE_ENV=production`, because `env.ts` no longer
  reads `NODE_ENV` (Step 44). Only development and the end-to-end suite use the test database.
- **Names:** `startEngine` / `stopEngine` / `getEngineStatus` instead of the issue's
  `…EnginePool` names: callers get "the engine", whichever implementation it is.
- **Not here:** installing Stockfish on EC2 and its credit (#62), the bot game itself (#60), the
  load test that sets `BOT_ENGINE_POOL_SIZE` (#63).

## Step 75 — Bot strength: 8 levels and a custom Elo, calibrated separately (GitHub issues #93, #148)

- **`src/engine/strength.ts`** holds the 8 levels, the custom strength and the per-move limits as pure functions. The bot loop (#60) and the API (#62) use them; nothing inside reads the engine or the clock.
- **Levels 1–3 use `Skill Level` plus a depth limit**, because Stockfish's `UCI_Elo` starts at 1320. Levels 4–7 use `UCI_LimitStrength` + `UCI_Elo`. Level 8 sends no strength option (full strength) and thinks for `BOT_MAX_MOVETIME_MS`.
- **Starting values only.** The issue's offline calibration (200+ games per level with fastchess) needs Stockfish and real CPU time, so it moved to #148 and the code could ship to unblock #60. `docs/bot-strength.md` says the ≈Elo values are estimates until then.
- **The clock budget of #61 lives here too** (`thinkBudgetMs`): `min(think time, time left / 30 + 0.8 × increment)`, from 50 ms to `BOT_MAX_MOVETIME_MS`. Every level uses this one formula. A test plays 150 full-budget moves in 10+0 without running out of time.
- **Human pace:** a reply never shows sooner than 400 ms after the player's move (`humanPaceDelayMs`). The wait counts on the bot's clock.
- **Validation** throws `EngineRequestError`, naming the field and its range.

## Step 76 — The bot-game columns ship before the bot code (GitHub issue #153, for #60)

- **Migration first, in its own pull request.** The End-to-end check runs against the shared test database, which `test-db-migrate.yml` migrates only after a merge to `main`. Drizzle's `select()` lists every column in the schema, so once `schema/games.ts` has the new columns, every game read and save fails there until the migration is applied. That is true even for today's code. So a PR that adds columns to a table the code reads can't pass End-to-end before the merge. #152 (the bot code) failed for that reason, and so did this one.
- **So this PR merges with an admin bypass of End-to-end, and #60's code follows normally.** Everything else passes: the unit, integration and PGlite migration tests. The failure is only the environment (missing columns), and the migration only adds.
- **Safe to ship alone:** nullable or defaulted columns, two check constraints that existing rows satisfy (`bot_color` null), and the enum value `aborted`, which nothing produces until #61. Production deploys migrate before reloading the server.
- **All of the bot epic's columns at once:** #60's, plus #141's `bot_character_id` and #142's `hints_used`, `hint_plies` and `assisted`, as the epic decided. Later bot issues then need no migration.
- **The lasting fix is QuickChess_E2E#15:** End-to-end on a fresh Postgres with the PR's own migrations.

## Step 77 — The bot as a player: its seat, the saved columns and the move loop (GitHub issue #60, epic #16)

- **The bot is a seat, not a special case.** `BOT_PLAYER_ID` (`bot:stockfish`) sits in `white` or `black` like a player. Account ids are UUIDs and a browser's id comes from its session, so no browser can act as the bot. Its moves go through the same `makeMove` as everyone's: legality, turn, clocks and endings are checked once, in one place.
- **The loop listens to `game-updated`** (`services/bot-player.service.ts`), so the games service doesn't know the engine exists. On the bot's turn it searches from the start position with every move (the engine then sees repetitions), within the clock budget of #93/#61, waits for the 400 ms human pace, then plays. An answer is applied only if the game is still the same object, active, bot to move, with the same **move token** (moves played + takebacks). The token is computed from the game, not stored: nothing can forget to update it.
- **One search per game.** It is aborted when the game ends, leaves memory, the token changes, or the server shuts down. A late answer is dropped with an info log (the logger has no debug level).
- **Engine failures are reported, not handled yet.** `onBotEngineFailure` is the hook #61 uses to retry once, then abort the game. An illegal engine move is one of these failures (`ILLEGAL_MOVE`), never applied.
- **The bot's display name is its player name** ("Stockfish · Level 5", or "Stockfish · 1800" for a custom Elo). The lobby, the game page and past games then show it without special cases, and it is what's saved on the bot's side.
- **Presence:** the bot is always present for the reconnect rule (`syncPresence`), and `opponent_presence` says connected. But the WebSocket layer counts it as gone from the room, so a finished bot game closes right after its final state: no rematch with the bot. #61 adds the explicit `409` for rematch actions.
- **The columns came first, in #153** (Step 76): this step only reads and writes them. `saveFinishedGame` stores the bot's side as a null user id; past games and the replay return `bot` and `takebacks`.
- **`BOT_FAKE_LINE`** (fake engine only, which already needs the test database) gives the end-to-end suite a deterministic loss (Fool's mate, QuickChess_E2E#14).
- **Not in this step:** creating bot games over HTTP (#62), the bot-game rules (#61), takebacks (#94), hints (#142). `createBotGame` exists for them and for the tests; nothing in production calls it yet.

## Step 78 — The rules of a game against the computer (GitHub issue #61, epic #16)

- **The bot's clock is a person's clock.** It runs from the player's move until the bot's move is played: the queue wait, the search and the pace wait all count. The think budget is #93's `thinkBudgetMs`; the 400 ms pace is capped at time left / 30, because otherwise a bot with a few seconds left would spend 400 ms a move and lose on time. A test plays 150 moves of 10+0 with an engine that thinks for its whole budget (the longest custom setting): the bot never runs out. If it still does (an overloaded server), the player wins on time, which is fair, and a `bot ran out of time` warn log says how long the search and the queue took.
- **Retry once per move, then abort.** Any failure (crash, deadline, busy queue, unavailable engine, an illegal answer) is retried with a new search; the pool has already replaced a crashed or stuck process. The retry gets the remaining clock, not a fresh one. A second failure on the same move token ends the game `aborted` through `abortBotGame`, unless a deadline had already passed (that result stands). Counting per move means a game with two unrelated hiccups an hour apart goes on.
- **`aborted` carries its cause in live games** (`result.abortedBecause`: `engine_failure` or `no_first_move`), so the page can say "the computer had a problem" instead of blaming the player. It isn't saved: past games show `aborted` alone, and both causes count the same (not at all). A missed opening move in a bot game is `aborted` rather than a loss whichever side plays White, so a bot that never manages to move can't win either.
- **Away limit: 5 minutes** (`BOT_ABANDON_TIMEOUT_MS`) instead of 1, chosen in `syncPresence`. Practice games are often left for a moment; the limit only frees server capacity, and the player's clock runs meanwhile.
- **Draw answers go through `acceptDraw` / `declineDraw` as the bot**, like its moves through `makeMove`: one set of checks. The rules are pure (`game/bot-draw.ts`): accept only at +0.3 pawns or less for the bot with at most 13 points of pieces a side. Too much material or a repeat offer within 5 moves (10 plies) is declined without a search, which also stops offer spam from costing engine time. An evaluation error declines (the game goes on; it is not an engine failure of the move). The answer is given after the offer's own update has gone out, so browsers never see them out of order.
- **On its own turn the bot answers before it moves.** The move waits for the pending draw answer; an accepted draw ends the game and the move is dropped. Otherwise the bot's move would silently decline every offer made on its turn.
- **No rematch with the bot.** The three rematch actions give `409 NOT_ALLOWED_IN_BOT_GAME`, and a finished bot game leaves memory on the next tick (the service no longer relies on the WebSocket layer noticing the bot is "gone"). "Play again" is a new bot game (#62).
- **Not in this step:** leaving aborted games out of the stats and the past-games filters by opponent (#62), the HTTP route that creates bot games (#62), takebacks (#94), hints (#142).

## Step 79 — The Android app's old token login is removed (GitHub issue #157, epic #138)

Since 1.0.13 the Android app runs its page on `https://chess.quadtekk.in` and signs in with the website's cookies (frontend #136, Step 73), and `MIN_ANDROID_VERSION=1.0.13` is live. Nothing uses the token login of #99 (Step 62) any more, so it goes now, on its own, instead of inside the better-auth switch-over (#131), which then has one login path to move.

- **Removed:**
  - tokens in the body of `/auth/signup`, `/auth/login`, `/auth/refresh`, and `{ refreshToken }` on refresh and logout;
  - `POST /ws-tickets` and the tickets service, `?ticket=` and `?client=` on the WebSocket;
  - bearer tokens (`readBearerToken`, `authenticateBearer`, `checkAccessToken`);
  - the `X-QuickChess-Client` header (`readAppClient`, `CLIENT_HEADER`) and the CSRF exemption it gave;
  - `APP_ORIGINS`, `isAppOrigin` and the app branch of CORS;
  - the codes `MULTIPLE_CREDENTIALS`, `BAD_AUTHORIZATION` and `BAD_CLIENT`.
- **What a request with the old pieces gets now:** a bearer token is ignored (no cookie → `401 MISSING_TOKEN`); the header changes nothing; a request from `https://localhost` is refused like any other site (CORS, `403 FORBIDDEN_ORIGIN`, WebSocket 403).
- **The app version comes only from the User-Agent** (`QuickChessAndroid/<version>`, #145), for the minimum version (426 / 4426) and Insights.
- **Old apps are not a reason to keep code.** Apps before 1.0.12 sent only the header, so they no longer get the blocking "Update required" screen: their calls are refused before it. They still show the automatic "Update ready" banner at start, and players on those versions must update. _Not taken:_ keeping the header, `APP_ORIGINS` in CORS and moving the version check before the CSRF check, only so those apps keep the blocking screen.
- **Left for later:** the JWT/refresh cookies and `/auth/*` (#131), the admin JWT (#133), `JWT_SECRET`, `jose` and `password_hash` (#137).
- **Production:** no `.env` change is needed. `APP_ORIGINS` can be deleted from the server's `.env`; if it stays, it is ignored (the settings check ignores names it doesn't know).
- **Tests:** the ticket tests are deleted with the tickets.
  - `tests/integration/http/app-clients.test.ts`: a bearer token alone → `401 MISSING_TOKEN`; a bearer next to the cookie is ignored; the header changes nothing (cookies, no tokens, no `BAD_CLIENT`, no 426 from a low version in it); `POST /ws-tickets` → 404; refresh and logout ignore `{ refreshToken }` in the body (the session still renews with its cookie); `https://localhost` gets no CORS and `403 FORBIDDEN_ORIGIN`.
  - `tests/integration/websocket/ws-app.test.ts` (new): a User-Agent below the minimum → closed `4426` with the minimum as the reason; at the minimum → `authenticated`; `?client=` and `?ticket=` are ignored (cookie → `authenticated`, no cookie → `4401`); origin `https://localhost` → HTTP 403.
  - `tests/unit/config/env.test.ts`: a leftover `APP_ORIGINS` is ignored, not an error.

## Step 80 — Bot games through the API (GitHub issue #62, epic #16)

- **The engine runs on the server, behind the API.** Browsers never run Stockfish and never see its output: the levels, the engine's name and the custom ranges come from `GET /bots`, and a bot game is a normal game whose moves arrive over the WebSocket. One engine for every client, results that can't be faked, and the same rules as a game between people.
- **The bot is a seat, not a fake user** (Step 77). No account is created for it, nothing in `users` changes, and stats can't confuse it with a person: a saved bot game has a `bot_color`, and that is what `opponent=human|bot` filters on.
- **Off by default.** `BOT_GAMES_ENABLED=false` until Stockfish is installed (#63). Off, or with an engine that can't run, `GET /bots` says `enabled: false` and `POST /games/bot` answers `503 BOT_UNAVAILABLE` before looking at the body. The flag is checked per request, so turning it on needs only a restart.
- **The engine's own numbers.** The custom Elo range is what Stockfish reports in its handshake, so the validator is built per request from it. The pool starts processes lazily, so `Engine.warmUp()` starts one when the range isn't known yet; the server also warms up at startup when bot games are on. This is the first place the API waits on the engine, and only once.
- **Limits, in order:** 401 (no session), 429 (30 started an hour per player), 503 `BOT_UNAVAILABLE`, 400 (the body), 409 `BOT_GAME_LIMIT` (one active bot game per player; `details.gameId` lets the app offer "Continue"), 503 `BOT_BUSY` (`MAX_BOT_GAMES`, default 3, or `MAX_LIVE_GAMES`). `BOT_BUSY` comes with `Retry-After: 30`: the condition clears by itself as games end. A bot game still takes a live-game slot like any other.
- **Stats per opponent, never mixed.** `/me/stats` stays "against people" by default, so today's record keeps its meaning; `?opponent=bot` is the record against the computer. Aborted games (no result) and assisted games (takebacks or hints) don't count anywhere. Past games list everything, with `outcome: 'aborted'` and `assisted` for the badges; `result=draw` doesn't include aborted games.
- **10+0 only for now** (the decision on #62): `GET /bots` lists it and `POST /games/bot` accepts no other. When #22 adds time controls, the list grows without changing the API's shape.
- **Not in this step:** characters (#141: `GET /bots` lists them instead of bare levels, and `POST` takes `characterId`), the hint allowance (#142), takebacks and their codes (`NOT_A_BOT_GAME`, `TAKEBACK_NOT_AVAILABLE`, #94), installing Stockfish in production (#63).

## Step 81 — Every session is a better-auth session (GitHub issue #131, epic #138)

Step 71 (#130) put better-auth next to the old login; this step moves every player session onto it. The old JWT pair (`qc_access` 15 minutes, `qc_refresh` 7 days with a `refresh_tokens` row, Steps 36 and 59) is gone.

- **Two backend PRs, not one.** This PR switches the server; the frontend on `main` and app 1.0.13 still call `/auth/*`, and the E2E check runs this branch against them. So `/auth/signup`, `/auth/login` and `/auth/logout` stay as thin wrappers around better-auth with the old bodies and error codes, and #161 removes them once the frontend calls `/api/auth` (FE #123), a new Android build is out and `MIN_ANDROID_VERSION` is raised. _Not taken:_ one PR with the frontend at the same time (the E2E check would fail until both are merged; the installed app would break at deploy).
- **The wrappers:** sign-up → `signUpEmail` (name = username); login → `signInEmail` if the login has `@`, else `signInUsername`; logout → `signOut`. better-auth's codes are mapped to the old ones (`USERNAME_IS_ALREADY_TAKEN` → `409 USERNAME_TAKEN`, `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL` → `409 EMAIL_TAKEN`, wrong username/email/password → `401 INVALID_CREDENTIALS`); validation stays the old zod schemas (`400 VALIDATION_ERROR` with details). `POST /auth/refresh` always answers `401 MISSING_TOKEN`, so a page that still tries to renew goes to its login screen.
- **One error code for "no session":** `401 MISSING_TOKEN`, also for an expired, deleted or forged session. `TOKEN_EXPIRED` and `INVALID_TOKEN` are removed: with no renewal call, every case means the same thing for the page (sign in again). The code keeps its old name until #161 so the current frontend understands it.
- **Session settings:** 7 days, renewed by use (once a day), `cookiePrefix: 'qc'` → `qc.session_token`; httpOnly, `SameSite=Lax`, `Secure`, path `/` as before. `useSecureCookies: false` only stops better-auth adding the `__Secure-` prefix, whose rules differ on `http://localhost`; `Secure` is still set on the cookie. `ACCESS_TOKEN_TTL` and `REFRESH_TOKEN_TTL` are removed from the settings.
- **5-minute cookie cache for HTTP** (`qc.session_data`, signed): most requests skip the `sessions` lookup. The price: a copied cookie pair keeps working for up to 5 minutes after sign-out (Open items). _Not taken:_ no cache (a database read on every request, also on a page's 3–4 calls at load). The WebSocket reads the database (`disableCookieCache`) when it connects and when it checks again, because a socket lives much longer than 5 minutes.
- **WebSocket:** the connection stores its session id and expiry. Sign-out deletes the session row, better-auth's `session.delete.after` hook emits `session-ended`, and only that session's sockets close with `4409` (before: every socket of the user). The heartbeat (10 s) reads a session again once its expiry has passed: renewed → keep it, otherwise close `4409`. The per-message expiry check is removed: the cookie can't change on an open socket and renewal happens on HTTP, so a late check by up to 10 s costs nothing.
- **Data from before better-auth is deleted, not moved** (decided in Step 71). `npm run db:delete-pre-better-auth-data` (once on production after the deploy, `--dry-run` first) deletes the accounts with no `accounts` row and their saved games, in one transaction; it refuses the test database. Admins, logs and Insights snapshots stay. Such accounts can't sign in until then (`401 INVALID_CREDENTIALS`) and their usernames stay taken. The script goes in #161.
- **Tests run better-auth on its in-memory adapter** (`tests/support/test-auth.ts`, `setAuth`): no database, the real session code. `createTestPlayer` makes a user and a session directly (no bcrypt), with a cookie signed like better-auth's. `tests/db/` keeps the Drizzle adapter on PGlite.
- **No session token, and for browsers no user id, in sign-up and sign-in bodies.** better-auth answers `{ token, user }` (the token for clients without cookies); an after-hook in `auth.ts` deletes `token` from the answers of `/sign-up/email`, `/sign-in/email` and `/sign-in/username`, in place, so the Set-Cookie headers are untouched. QuickChess uses only the httpOnly cookie, and a token in the body is one an XSS bug could read. For HTTP requests the answer is also rebuilt without `user.id` (no ids to the frontend); the `/auth` wrappers call these routes through `auth.api` (no request) and keep the id they need. _Not taken:_ leaving them (no client needs them).
- **`get-session` sends no token and no ids** (`session.token`, `session.id`, `session.userId`, `user.id`), following the rule that ids never reach the frontend. Only for HTTP requests (`ctx.request`): the server's own `auth.api.getSession` calls go through the same hook and need the ids. The answer is a new object, so better-auth's own session object is never changed.
- **An expired session closes with reason `Session expired`, a signed-out one with `Signed out`** (both `4409`). Found by the tests: when the heartbeat reads an expired session again, better-auth deletes the row, so the sign-out hook fired first and said `Signed out`. The hook now passes `expired` (the row's end time has passed) in `session-ended`.
- **Two sign-ups of one account at once: the loser still gets the old 409.** Found by the E2E check (two runs recreating the same throwaway account at once): both requests pass better-auth's "already taken?" check, the unique index refuses the second insert, and better-auth reports only `422 FAILED_TO_CREATE_USER`, which the wrapper passed on as a 500. The E2E setup retries its login only on `USERNAME_TAKEN` / `EMAIL_TAKEN`, and the old login answered 409 here. Now `/auth/signup` looks the username, then the email, up again after that error and answers `409 USERNAME_TAKEN` / `EMAIL_TAKEN`; if neither exists it stays a 500. `/api/auth/sign-up/email` is left as better-auth answers it (422, user's call); the frontend's own client (FE #123) meets it later. _Not taken:_ making sign-ups of one username wait for each other in the server (works only with one process, more code); accepting the 422 in the E2E helper (would hide a regression).
- **Messages sent before `authenticated` are held, not refused.** Found by the E2E check (a reload, a rematch and a join, each failing at random): the socket's session check is now a database read (often hundreds of ms against the shared test database), not a JWT check, so the window before `authenticated` grew. The frontend on `main` shows the game from HTTP and only checks that the socket is open, so a move right after a reload got `NOT_AUTHENTICATED` and was undone on the page. Production reads Neon too, so players could hit it. Now up to 10 messages per connection are held during the check (still counted by the rate limit) and handled in order after `authenticated`, `game_state` and `opponent_presence`; a refused connection drops them; an 11th gets `NOT_AUTHENTICATED` as before. _Not taken:_ checking the socket against the 5-minute cookie cache (fast, but a signed-out cookie could open sockets for 5 more minutes); only fixing the frontend (installed apps and the frontend on `main` keep sending early). The frontend should still wait for `authenticated` before sending (FE #141).
- **Review of PR #163 (six fixes):**
  - _A failed session check on connect no longer stops the server._ It ran as `void connectToGame(...)` with no catch; a database error was an unhandled rejection, and `server.ts` exits on those (every live game ended). Now it is logged, only that connection closes with the new `1011` (`SERVER_ERROR`, standard "internal error": the page reconnects) and its held messages are dropped.
  - _`/list-sessions` and `/change-password` are switched off_ (404, `disabledPaths`, user's call): they answer with session tokens in the body (every device's; the new session's), which page JavaScript could read. Nothing uses them yet; they come back with their features, tokens removed. _Not taken:_ removing the tokens from their answers now (code for routes nobody calls).
  - _Logout removes the cookies even when ending the session fails_ (e.g. the database): otherwise the 5-minute cache cookie kept the browser signed in and the session cookie worked again later. The row stays until it expires; logged as an error.
  - _Login routes on the email check, not on "contains @":_ usernames like `a@b` are allowed and signed in through `signInEmail` before.
  - _Every refusal on login is `401 INVALID_CREDENTIALS`:_ better-auth checks a username's length and form (and an email's) before looking it up, with its own codes (`USERNAME_TOO_SHORT`…), which became 500s. Any 4xx from its sign-in now maps to 401; a 5xx stays 500.
  - _WebSocket session reads never renew the session_ (`disableRefresh`): a renewal sets a new 7-day cookie that a socket can't deliver, and the renewed row stops the next HTTP request from renewing too, so the browser's cookie ran out while the session was still valid. Only HTTP renews.
- **A player in a game may finish it** (reviewer's rule): a session that runs out while its connection's game is waiting or being played doesn't close the connection; the heartbeat skips it, and the session hook's `expired` (an HTTP read found it gone) is ignored for it. When the game finishes, after its result, the session is read again and the connection closes with `4409 Session expired` if it is gone. Sign-out (`expired: false`, later "sign out everywhere" or a ban) still closes at once; a new connection always needs a valid session. With renewal by use a session normally has 6+ days left when a game page opens, so this is rare.
- **One device per account; a game connection is checked only on connect** (user's rules, PR #163 comment):
  - _A sign-in or sign-up ends the account's other sessions_ (better-auth's `session.create.after` hook), whatever the device. Their game connections close at once with `4409 Signed in on another device`; the new device opens the running game and plays on (the 1-minute away rule covers the switch). This replaces "sign-out on one device leaves the others", and makes "sign out everywhere" the same as signing in again.
  - _Why each session ended travels with `session-ended`_ (`reason`: `signed_out`, `signed_in_elsewhere`, `expired`, `ended`) instead of `expired`. better-auth's delete hook only sees the row, so the sign-out before-hook and the create hook announce the reason first, keyed by a SHA-256 of the token; an unannounced deletion is better-auth's own (expired on read). Any other deletion (a ban, later) closes with `Session ended`.
  - _The old device is told why:_ a replaced session's token hash is kept in memory until its end time, so its next HTTP request gets `401 SIGNED_IN_ELSEWHERE` and a reconnect `4409 Signed in on another device` instead of a bare 401/4401. A restart forgets them (plain 401). Up to 5 minutes the old cache cookie still passes HTTP checks, as for sign-out; the socket always reads the database. A socket whose connect check was mid-read when its session ended is closed after the read (sessions ended on purpose are remembered for a minute). _Not taken:_ a column on the session row (a migration for a message); refusing the new sign-in while a game runs (the user wants to switch devices mid-game).
  - _Running out of time never closes a game connection_ (kept from the review above); only the two sign-outs do.
- **The cache cookie stays signed, not encrypted** (user's call): `qc.session_data` carries the user's email, IP and user agent, readable by anyone holding the cookie but not by page JavaScript. better-auth's `strategy: 'jwe'` would encrypt it if that changes.
- **Left for later:** removing the wrappers and the deletion script (#161); the admin login on better-auth, and with it `jose`, `JWT_SECRET` and `lib/auth/tokens.ts` (#133); dropping `refresh_tokens` and `users.password_hash` (#137).
- **Live check** (port 3015, PGlite with every migration, the real Drizzle adapter): sign-up 201 with `qc.session_token` (7 days, HttpOnly, Secure, Lax) and `qc.session_data`; `/me` 200; login by username and by email 200; wrong password, unknown user and an old account → 401 `INVALID_CREDENTIALS`; a taken username, email or old account's username → 409; reserved username, bad email → 400 with details; refresh → 401 `MISSING_TOKEN`; an old `qc_access` cookie or none → 401. `/api/auth/sign-in/username` 200 and its cookie works on `/me`. Two devices in one game: device 1 signs out → only its socket closes `4409 Signed out`, device 2 stays; device 1 reconnects → `4401`. The deletion script: dry run and real run `{ games: 1, users: 1 }`, a second run 0, the old username can sign up again.
- **Tests:**
  - `tests/integration/http/auth.test.ts` (rewritten): the wrappers (cookies and their flags, 409/400/401 codes, every login form, an account without a better-auth password, an unexpected better-auth error → 500, refresh always 401, logout ends only this device's session); `/api/auth` answers without the token or ids (sign-up, both sign-ins, get-session from the database and from the cache cookie, `null` without a session) while the server's own `getSession` still sees them; `/me` → 401 `MISSING_TOKEN` with no, a changed, an unknown or an old cookie and after 7 unused days; renewal after a day (new cookie, 7 more days); the 5-minute cache window after a deleted session.
  - `tests/integration/websocket/ws.test.ts`: 4401 for an unknown, changed, old or expired session and for a cache cookie of a deleted session; messages are handled past the end time; the heartbeat closes an expired session (`Session expired`), keeps one renewed over HTTP, and keeps the connection when the check fails; sign-out (wrapper and `/api/auth`) closes only that session's sockets (`Signed out`); deleting all of a user's sessions closes every device; after sign-out that device gets 4401, the other connects.
  - `tests/db/better-auth.test.ts` (PGlite, the Drizzle adapter installed with `setAuth`): the wrappers write the same rows as `/api/auth` and nothing in `refresh_tokens`; the old 409 codes, also for the loser of two sign-ups at once (the "already taken?" check made to miss once, so the unique index refuses the insert: `USERNAME_TAKEN`, `EMAIL_TAKEN`, nothing taken → 500, and `/api/auth` itself → 422; both 409 cases fail without the fix); no token or ids in sign-in and get-session; renewal moves `expires_at`; sign-out and an expired read delete the row and emit `session-ended` (`expired` false / true).
  - Review fixes (each test fails without its fix): `tests/db/better-auth.test.ts`: `/list-sessions` and `/change-password` → 404 (no token in the answer; password and sessions unchanged), the 72-byte check moved to `/verify-password`. `tests/integration/http/auth.test.ts`: a username with `@` signs in; `USERNAME_TOO_SHORT`/`_TOO_LONG` and a mocked `INVALID_EMAIL` → 401, a 5xx → 500; logout with a failing sign-out → 204 and both cookies expired with their attributes. `players.service.test.ts`: a WebSocket read after a day doesn't renew (expiry, row and cookies unchanged) and the next HTTP read still does. `ws-edge.test.ts`: a failed check on connect → `1011`, held messages dropped, no unhandled rejection, the next connection accepted. `ws.test.ts` (sessions shortened in the store instead of moving the clock, which would end the game on time): a session that runs out mid-game, also after an HTTP read found it gone: the game goes on, and the connection closes with `Session expired` right after the result; one that runs out while waiting stays; a sign-out mid-game still closes at once; after the game the heartbeat closes it, keeps one renewed over HTTP, and keeps the connection when the check fails. The fast-heartbeat server now takes the shared HTTP server's place for its test (two WebSocket servers following the same games removed a finished game).
  - `tests/integration/websocket/ws-edge.test.ts` (the session check held open): a move sent before `authenticated` is made after the first state and the next state has it; held messages run in order; past 10 the rest get `NOT_AUTHENTICATED` and the first 10 still run; a refused connection (4401) runs nothing it held. All four fail with holding switched off.
  - `tests/db/pre-better-auth-data.test.ts` (new, PGlite): only accounts without an `accounts` row and every game they played (moves too) go; admins, better-auth accounts, sessions and logs stay; the dry run changes nothing; a second run deletes nothing; a failing step rolls everything back. `tests/unit/scripts/scripts.test.ts`: the command with `pg` faked (dry run, refusing the test database, failure → exit code 1); no database is touched.
  - `tests/unit/services/players.service.test.ts` (`readPlayerSession`), `tests/unit/lib/auth/tokens.test.ts` (the admin token only), and smaller updates in admin, app-clients, app-version, env, leftovers and ws-edge. Removed with their code: the auth, refresh-token and users/refresh-token repository tests.
  - Helpers: `tests/support/clock.ts` (`moveClockBy`: only `Date` is faked, since better-auth and jose read `new Date()`), `createSessionFor` (a second device), `sqlClient` on the PGlite helper.

## Step 82 — Takebacks in bot games (GitHub issue #94, epic #16)

- **Over the WebSocket, not HTTP:** a takeback is a game action like a move, so it goes through the same connection, limiter and `game_state` broadcast.
- **What is taken back depends on whose turn it is.** On the player's turn: the bot's reply and the player's move (2 plies), so the player is to move again. While the bot is thinking: only the player's move (1 ply), and the search is aborted. `takebacks` is part of the bot's move token, so an engine answer that still arrives is dropped.
- **Clocks aren't restored.** Giving time back would make a takeback a way to gain time; the side to move's clock simply runs from now. The one special case is going back to the start: as before White's first move, no clock runs and the 60 s opening-move rule starts again.
- **chess.js `undo()`** keeps its repetition counts, so `ChessPosition.undo` reuses it instead of replaying the game; tests check threefold repetition across a takeback.
- **One "assisted" rule** (`isAssisted`, shared with hints in #142): in the game view, the saved game and the stats. The saved game keeps only the final line, plus `takeback_count`.
- **One takeback a second per game** (`429 TAKEBACK_TOO_SOON`) on top of the message limiter, so a stuck key can't unwind a whole game in one go.

## Step 83 — A game needs one real player (GitHub issue #166, epic #16)

- **Never computer against computer.** One rule, `hasOneRealPlayer` (`game/bot.ts`): at most one
  seat is the computer; with `bot` set, it is the seat `bot.color` names and the other seat is a
  real player; without `bot`, no seat is the computer. It was true by construction already (one
  `bot` per game, the other seat the logged-in player); now it is checked, so a later change
  (characters, #141) that broke it fails loudly instead of playing and saving such a game.
- **Where:** creating, starting a bot game and joining refuse the computer's id before anything
  changes; `startGame` checks the rule as the last safety net (join, rematch, bot game) and
  removes the game it refuses; `saveFinishedGame` never writes a game that breaks it. Each is a
  bug, so `500 INTERNAL_ERROR` and an `error` log, never a player-facing code.
- **No database rule** (agreed): no migration and no CHECK constraint. _Alternative:_ a CHECK that
  the bot's seat holds no user id (stricter, but it needs a migration of the shared test
  database, and it can't say the other seat is a real player, because account deletion sets
  that id to null).
- The frontend refuses such games too (Quick-Chess/QuickChess_Frontend#58).

## Step 84 — Stockfish in production (GitHub issue #63, epic #16)

- **Official release builds, pinned.** `scripts/install-stockfish.sh` installs one Stockfish
  version (19), the official Linux `universal` build for x86-64 or ARM64, and refuses a download
  whose SHA-256 isn't the one written in the script. _Alternatives:_ the distribution's package
  (old versions, different on every image), building from source (a compiler on the server,
  minutes of build), the AVX2 build (faster, but fails on an older CPU). The universal build is
  slower than the CPU-specific ones, but bot games cap think time anyway.
- **Versioned and read-only:** `/opt/stockfish/<version>/`, `chmod a-w`; `STOCKFISH_PATH` names
  the version, so an upgrade installs beside the old one and a rollback is one line of `.env`.
  The script is idempotent: a second run only checks the install.
- **Upgrades go through a pull request** (version + checksums), so the **Engine tests** workflow
  installs and tests the new binary before a server sees it. It is not a required check: it
  downloads from GitHub and would block unrelated PRs when that fails.
- **The real-engine suite is opt-in** (`STOCKFISH_PATH`): the required checks keep using the
  stand-in engine, which needs no download.
- **Capacity is measured, not guessed:** `scripts/load/bot-load.ts` compares the human move round
  trip with and without full bot games; the target is under 50 ms added at p95. Results and the
  chosen `BOT_*` values go in [docs/bot-capacity.md](docs/bot-capacity.md). Bot games stay off
  until it has run on the production instance type.
- **Licence:** Stockfish is GPLv3, run unmodified as a separate program and not distributed
  ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)); credited in the README and the app.

## Step 85 — Admins on better-auth, and the admin API (GitHub issues #133 and #8, epic #138)

The last login outside better-auth goes: `admin_users`, the `qc_admin` JWT cookie (`jose`, `JWT_SECRET`, `lib/auth/tokens.ts`, `admin-cookie.ts`), `POST /admin/login|logout`, `npm run admin:create` and the static page in `public/admin/`. Admins are now accounts in `users`, through better-auth's admin plugin.

- **Admins are normal accounts with `role = 'admin'`** (user's call; reverses Steps 40 and 50's "admins stay separate"). An admin signs in at `/api/auth` like a player, with the same cookie, and can play. The earlier worry, that a stolen player session would open the dashboard, doesn't apply: only a session whose account has the admin role passes. _Not taken:_ a separate admin sign-in route (two ways in to keep safe); an `is_admin` column next to `role` (two fields saying one thing; `role` is the plugin's).
- **The plugin's own fields:** `users.role` (default `user`), `banned`, `ban_reason`, `ban_expires` (user's call, instead of an own `is_restricted` flag: the plugin's ban already refuses the sign-in, deletes the sessions, lets a ban run out by itself and gives the reason). `sessions.impersonated_by` exists but is always null: impersonation is off (an admin needs no other account's view), but the plugin declares the column and better-auth's Drizzle adapter refuses every query without it ("Drizzle schema mismatch: Missing columns sessions.impersonatedBy", so every sign-up and sign-in was a 500). Found by the PGlite tests; the in-memory live check couldn't see it, since the memory adapter has no schema. _Not taken:_ removing the field in our adapter wrapper (code fighting the library).
- **`get-session` keeps the new fields** (user's call): `GET /api/auth/get-session` now also sends the signed-in user's own `role`, `banned`, `banReason`, `banExpires` and `session.impersonatedBy` (the sign-in and sign-up answers carry the same user fields). Step 81's hook still removes the token and the ids. Nothing about another user is sent, and nothing depends on these fields: the ban fields and `impersonatedBy` are always empty for anyone holding a session (a banned player has none), `role` only tells users what they are, and access never trusts them (`requireAdmin` reads the role from the database; the admin pages ask `/admin/session`). The server's own `auth.api.getSession` calls skip the hook and are unaffected either way. Kept so better-auth's answer stays in its standard shape for its own client (FE #123), whose admin plugin types expect these fields and can use `role` to show an admin link. _Not taken:_ removing the always-empty ones, or all of them with `role` (about 3 lines in the hook each; more of our code reshaping better-auth's answer, for no security gain). `/me` and the `/auth/*` wrappers build their own answers and don't include them.
- **The plugin's HTTP routes are all off** (`ADMIN_PLUGIN_PATHS` in `disabledPaths`): its `list-users` and `get-user` send user ids, `create-user`/`set-role`/`set-user-password`/`remove-user`/`impersonate-user` aren't wanted, and our error shape and logs should cover every admin action. `services/admin-users.service.ts` calls its functions (`auth.api.banUser`…) with the admin's headers, so the plugin's own permission check still runs.
- **The admin API (`/admin/*`, all behind `requireAdmin`):** `GET /admin/session` (`{ username, role }`: the frontend decides the screen from 401 / 403 / 200), `/live`, `/logs`, `/logs/summary` as before, and new `GET /admin/users` (newest first, search in usernames, 20 a page, up to 100) and `POST /admin/users/:username/ban|unban|end-sessions`. Users are addressed by username and shown without ids. Another admin can't be banned or signed out (`403 TARGET_IS_ADMIN`): admins are changed in the database, not from the page. Every action is logged with the admin's username.
- **`requireAdmin` reads the session from the database on every request** (`uncached`: no 5-minute cookie cache, but still renewed by use). Fixes #8: a signed-out, banned or demoted admin is refused at once. Admin requests are few, so the read costs little. Players keep the cache (Step 81).
- **A ban needs a reason** (1–200 characters), because the player reads it when signing in: `403 BANNED_USER`, "Your account is suspended until 30 Dec 2026: cheating" (`describeBan`, also used by the plugin's `bannedUserMessage`). The plugin would otherwise store "No reason". `days` (1–3650) is optional; without it the ban lasts until an admin lifts it. An expired ban is cleared by the plugin at the next sign-in. **The temporary `/auth/login` passes `403 BANNED_USER` through** (user's call) instead of turning it into `401 INVALID_CREDENTIALS` like its other refusals: the website and app use it until FE #123, and "wrong password" would hide the ban and its reason. Three lines, removed with the wrappers in #161. better-auth checks the password before the ban, so a wrong password stays `401` and doesn't reveal the ban.
- **A ban ends the player's sessions at once:** the session delete hook sees `banned = true` and passes the new reason `banned`, so the sockets close with `4409 Account suspended`, also mid-game. A banned player in a game loses it by the 60-second disconnect rule; no extra code. "End sessions" closes them with `Session ended`.
- **The default admin comes from `.env`** (`ADMIN_USERNAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, all required; user's call): created at every start if no account has that username or email (`services/default-admin.service.ts`), with role `admin` and a `credential` row (the password hashed by better-auth). Already an admin → nothing; a player holds the username or email → an error log, nothing created, the server still starts (it must not take over a player's account). The values are checked with `signupSchema`, so a reserved name like `admin` is allowed; a bad value stops the start, naming the setting but never the value. The password is never changed afterwards: changing `.env` doesn't change it. **Two servers starting at once** (parallel E2E runs on the shared test database, when no admin exists yet, e.g. after the nightly cleanup) both try to create it; the loser's insert is refused by the unique index, so it looks once more and, finding an admin, starts normally instead of failing the run. _Not taken:_ keeping `admin:create` (an extra step on every new server, and it read `process.env` outside `config/env.ts`).
- **The static dashboard is deleted now, not kept until the new one** (user's call, FE #153 builds the admin area in the frontend). Keeping it would have meant rewriting its login for better-auth: temporary code. Until FE #153 ships there is no admin page; the API works. `lib/auth/allowed-origins.ts` still allows the backend's own origin, which only that page used.
- **The test database's admins are deleted like other accounts** (user's call): the nightly cleanup deletes week-old accounts whatever their role, and the server creates the default admin again at its next start. _Not taken:_ skipping `role = 'admin'` in the cleanup, as it skipped `admin_users` (a special case nothing needs).
- **Settings:** `JWT_SECRET` is removed (unknown settings are ignored, so old `.env` files still start); `ADMIN_*` are new and required. The E2E workflow and the production `.env` need them before this merges, or the server doesn't start (production rolls back).
- **Live check** (port 3555, the real app, better-auth in memory): the default admin created, then "exists" on a second start; `/admin/session` 200 for the admin (with CORS for the frontend's origin), 401 without a cookie (also on an unknown `/admin` path), `403 NOT_AN_ADMIN` for a player. Users: newest first, case-insensitive search, paging, `pageSize=500` → 400. Ban without a reason → 400, of an admin → 403 `TARGET_IS_ADMIN`, unknown → 404 `USER_NOT_FOUND`, a player for 7 days → 200; their sign-in → 403 with the reason and end date; unban → sign-in works. End sessions → 204. A plugin route over HTTP → 404. After the admin signs out, the old cookie on `/admin/live` → 401 (#8; before `uncached` it was 200 for up to 5 minutes).
- **Migration `0010_free_toad`:** drops `admin_users` (production's old admin goes; the default admin replaces it at the first start), adds `users.role` (default `user`), `banned` (default false), `ban_reason`, `ban_expires`, and `sessions.impersonated_by`. Existing accounts become unbanned users; nothing to copy.
- **Tests** (1095 in all):
  - `tests/integration/http/admin.test.ts` (rewritten, 58): every admin route 401 without a session and 403 `NOT_AN_ADMIN` for a player; an unknown `/admin` path; changed, unknown and old `qc_admin` cookies; #8: after sign-out the old cookies (with the 5-minute cache cookie) get 401 at once while `/me` still trusts the cache, and a role taken away is 403 at once (both fail without `uncached`); the plugin's own routes 404; an admin can create a game; `/admin/session`, `/admin/live`; the user list (order, fields without ids, paging, case-insensitive search, bad queries); ban (sessions ended, end date, sign-in refused with the reason at `/api/auth` and `/auth/login`, a wrong password still a plain 401, no days = until lifted, expiry lifts it, any-case username, 404, 403 for another admin or yourself, every validation error, trimming); unban; end sessions.
  - `tests/unit/services/default-admin.service.test.ts` (new, 14): created with role admin and a bcrypt `credential` row and no session; signs in at `/api/auth` and passes `requireAdmin`; "exists" keeps a later password; a player holding the username, the email or both → nothing created, an error log; a failed password save removes the user; the start race (another server's admin appears → "exists"; no admin or a player → the error stands; fails without the retry); bad settings named, never their values; a password over 72 bytes.
  - `tests/db/admin.test.ts` (new, PGlite with every migration): the new columns and their defaults, `admin_users` gone, the default admin on the real tables, a player holding its name, ban / unban / end sessions writing the real columns and announcing `banned` / `ended`, the list's order, search and total in SQL.
  - `tests/integration/websocket/ws.test.ts`: a ban closes the player's sockets mid-game with `Account suspended` (fails without the hook's `banned` reason), the opponent stays; a banned player reconnecting → 4401; ending the sessions → `Session ended`.
  - Updated: `players.service` (`role`, `uncached` reads and renews), `env` (`ADMIN_*` required, a leftover `JWT_SECRET` ignored), the cleanup (admins deleted like other accounts), `pre-better-auth-data` and `admin-logs.http` (admins as better-auth users), `app`, `password`, `scripts`, `leftovers-2`, and the helpers (`createTestAdmin`, `role` on `createUserWithSession`). Removed with their code: `tokens.test.ts`, `admin-users.repository.test.ts`, and the `create-admin` and `checkLoginPassword` tests.

## Step 86 — Field details in better-auth's sign-up errors (GitHub issue #172, epic #138)

The website and the app move from the temporary `/auth/*` wrappers to better-auth's own routes (FE #123). `POST /auth/signup` answers a bad sign-up with `400 VALIDATION_ERROR` and `details: [{ path, message }]`, one per problem, and the sign-up page shows each message under its field. `POST /api/auth/sign-up/email` gave only the first message, with no field.

- **The hook's `VALIDATION_ERROR` now carries `details`** (`buildFieldIssues`, the helper the error handler uses for `/auth/signup`), so both routes describe a bad sign-up the same way and the rules stay in one place (`playerSignupSchema`). `message` stays the first problem, for clients that show one line. The body keeps better-auth's shape (`{ code, message, details }`, no `error` wrapper). _Not taken:_ the frontend checking the same rules before sending (a second copy of the rules to keep in step); one message above the form (the page would lose the per-field messages it has today).
- **Only sign-up changes.** `PASSWORD_TOO_LONG` (any route with a password) and better-auth's own codes keep their bodies: each is about one field the client already knows.
- **Permanent, not a bridge:** the native route stays after the wrappers go (#161).
- **Tests:** `tests/db/better-auth.test.ts` (PGlite): every rule's error has its field in `details`; a reserved username; several problems at once give one detail each, in field order, with the first as `message`; an empty body gives one per required field. `tests/integration/http/auth.test.ts`: the reserved-username answer in full.

## Step 87 — Hints in bot games (GitHub issue #142, epic #16)

- **The server's engine gives hints**, so they can be limited and recorded fairly: 3 per game
  (`HINTS_PER_GAME`, also in `GET /bots` as `hintsPerGame`). Any hint makes the game Assisted,
  the takeback rule (#94): saved and replayable, not counted. The saved game keeps `hints_used`
  and `hint_plies` (the columns came with #60's migration, so this step has no migration).
- **Full strength, `BOT_HINT_MOVETIME_MS` (300 ms), priority `hint`.** A bot move waiting for the
  pool always goes first, so hints can't slow a bot game down; a hint waits instead. _Alternative:_
  the bot's own level (a weak hint is no hint).
- **Counted only when shown.** The hint is for the move token (moves played + takebacks) it was
  asked at. A move, a takeback or the end aborts the search, and nothing is counted; so do
  engine failures and a full queue (`HINT_NOT_AVAILABLE`, `retryable: true`). One hint per game
  at a time.
- **The clock keeps running** while the hint searches: it's the player's thinking time.
- **Two messages:** the new count reaches every tab in `game_state`, then `hint` goes to the
  connection that asked only (another tab of the same player gets the count, not the move).
- **Error codes as in the issue, plus the usual ones.** Not the player's move →
  `HINT_NOT_AVAILABLE` (`retryable: false`). A finished game answers `GAME_OVER` like every other
  action, rather than `HINT_NOT_AVAILABLE`.
- **A WebSocket `error` now carries `details`** when the error has them (here `retryable`); before,
  details were dropped.
- **Counters for monitoring:** `getHintCounts()` (requested, served, dropped, failed), read by #95.

## Step 88 — A finished game leaves memory at once; no rematch (GitHub issue #177)

- **Server memory holds only waiting and active games.** When a game ends, every connection gets
  the final `game_state` (the result), the game leaves memory, and on the next tick its
  connections close with `4000` (`removeFinishedGame`: out of the map at once, `game-removed` on
  the next tick so the result goes out first). It is saved in the background as before and read
  only from the database from then on (`/me/past-games/<id>`). _Before:_ a 60-second rematch
  window (Step 17), shortened by a player leaving.
- **The rematch is removed outright**, server and messages (`offer_rematch`, `accept_rematch`,
  `decline_rematch` are now `INVALID_MESSAGE`; `rematch` / `rematchOf` left the game view; the
  codes `GAME_NOT_FINISHED`, `REMATCH_ALREADY_OFFERED`, `NO_REMATCH_OFFER`,
  `NOT_ALLOWED_IN_BOT_GAME` are gone). No code for older clients (the frontend dropped the
  rematch in FE #166). _Not taken:_ keeping the messages as no-ops for old pages.
- **A new connection to a finished game → `4404`**, with no database lookup: the WebSocket is for
  live games only. `GET /games/<id>` and join → `404 GAME_NOT_FOUND`; an action on it →
  `GAME_NOT_FOUND` too. `GAME_OVER` stays only for an action that arrives after a deadline passed
  but before the game's timer ran (`endGameIfTimeIsUp` ends the game, then refuses). _Not taken:_
  looking the id up in the database to answer "finished" (a query per refused connection, for a
  page that should open past games anyway).
- **Kept for old games:** the `rematch_of` column (no migration), `rematchOf` in past games and
  Insights' `rematchRate30d` (it falls to 0 within 30 days). Nothing writes `rematch_of` now, so
  the repository's retry without it (the foreign-key case) and `PG_FOREIGN_KEY_VIOLATION` are
  removed; the game and its moves are one plain transaction.
- **The session is no longer read again on a game connection** (user's call): neither at the end
  of the game nor by the heartbeat. Since Step 80 a session that runs out doesn't close a
  connection whose game is waiting or active; the re-read existed only for a finished game kept
  open for a rematch. Every connection now belongs to a waiting or active game and the end
  closes it, so `checkSessionAgain`, the connection's session expiry and `PlayerSession.expiresAt`
  are gone, and the session hook's `expired` reason closes nothing (`ClosingReason` in
  `ws-server.ts`). Sign-out, sign-in elsewhere, bans and "end sessions" still close at once
  (`4409`). The heartbeat only pings.
- **Bot games** behave as before (they already left memory on the next tick); the engine and the
  bot services are untouched.
- `getLiveGameStats` and `/admin/live` / Insights lose `inRematchWindow`.
- **Tests:** the rematch and rematch-window tests are replaced by "a finished game leaves memory
  at once" (each ending: the update while already out of memory, then `removed` on the next tick,
  no timer left; not listed, joinable or resignable), over the WebSocket "the end of a game"
  (resignation, checkmate, a draw agreed, the opponent away: the result then `4000`; a second tab
  then gets `4404`; the rematch messages are `INVALID_MESSAGE`), a session that runs out mid-game
  closing with `4000` (not `4409`) at the end, `GAME_OVER` for a move just after the clock ran
  out, and the one-real-player safety net through a join instead of a rematch.

## Step 89 — The old /auth/* routes removed: better-auth's routes only (GitHub issue #161)

- **Removed:** `POST /auth/signup`, `/auth/login`, `/auth/logout` and `/auth/refresh` (the wrappers
  kept while the frontend moved to better-auth, Step 81), with `auth.routes.ts`,
  `auth.controller.ts` and `loginSchema`. They now answer `404 ROUTE_NOT_FOUND`. Sign-up, sign-in
  and sign-out are better-auth's `/api/auth/sign-up/email`, `/sign-in/username`, `/sign-in/email`
  and `/sign-out` only, with better-auth's error bodies `{ code, message }`. The website and app
  1.0.14 use them since FE #123 (FE PR #164); the E2E API tests moved in E2E #42.
- **App 1.0.13 is not forced to update** (user's call): `MIN_ANDROID_VERSION` stays 1.0.13,
  because the app's live update already serves it the new sign-in. _Not taken:_ raising it to
  1.0.14 (a store update for every player, for a page the live update already replaced).
- **The deletion of pre-better-auth data is done and its script removed:** the user ran
  `db:delete-pre-better-auth-data` once on production before this change (Step 71), so the
  script, `db/pre-better-auth-data.ts`, its test and the npm script are gone.
- **`TOKEN_EXPIRED` (4409) is renamed `SESSION_ENDED`**: there are no tokens, and since #177 a
  session that runs out never closes a game connection; the code stays `4409`. **`MISSING_TOKEN`
  keeps its name** (the frontend maps it; renaming it would be churn across both repos for no
  change in behaviour).
- **`auth.ts`:** the id and token are now stripped from every sign-up/sign-in answer without the
  `ctx.request` check: only the wrappers called better-auth without an HTTP request.
- **Tests:** the wrapper tests are now tests of better-auth's routes (sign-up 200 with cookie
  attributes and bcrypt; taken username 400 / email 422; `VALIDATION_ERROR` details; sign-in by
  username and by email in any case; wrong password 401 with no cookie; sign-out 200, cookies
  expired, row gone; bans `403 BANNED_USER` by email too; two sign-ups at once: one 422
  `FAILED_TO_CREATE_USER`), plus "the old /auth/* URLs → 404". The CSRF and app-version tests use
  `POST /games` and the better-auth routes instead of the wrappers.
- **Not done (follow-up):** ~~`/api/auth/sign-out` leaves the cookies in place if deleting the
  session fails~~. Wrong, corrected in Step 90: better-auth logs the failed delete and removes the
  cookies anyway, as the wrapper did. The rest of the epic's cleanup is #137.

## Step 90 — better-auth: the old login's last pieces removed, and a schema review (GitHub issue #137, part 1)

The last step of epic #138's switch-over. **The move as a whole** (Steps 71, 81, 85, 86, 89):
sign-up, sign-in, sessions and sign-out are better-auth's (`/api/auth/*`), with bcrypt kept so
every password still works; one httpOnly session cookie per device instead of the JWT access
token, the rotating refresh token and the app's bearer tokens; admins are users with
`role = 'admin'` (the admin plugin) instead of `admin_users` and an admin JWT. Gone along the
way: `jose`, `JWT_SECRET`, the token TTLs, `APP_ORIGINS`, `/ws-tickets`, `X-QuickChess-Client`,
`/auth/*` and the one-off deletion of pre-better-auth data.

- **When** (user's call): now, for what exists. The issue said "after every other sub-issue",
  so that the docs could cover Resend, Google and passkeys too; each of those issues documents
  its own settings and routes instead (AGENTS.md already requires it).
- **Migration `0011_drop_refresh_tokens`** (drizzle-kit): drops the `refresh_tokens` table.
  Nothing has read or written it since #131 except the nightly test-database cleanup, so the
  running version is unaffected while the deploy migrates.
- **`users.password_hash` in a second PR** (user's call): better-auth's Drizzle adapter reads
  with `select()`, which lists every column in our schema file, and the deploy migrates before
  it reloads (a rollback keeps the migrated database). Dropping the column in the same deploy
  that removes it from the schema would break sign-ins for the seconds before the reload, and a
  rollback for good. So part 1 leaves it; part 2, deployed after, drops it.
  _Not taken:_ one PR, accepting the moment of errors and a manual fix on rollback.
  _Correction (Step 91):_ the split doesn't avoid that. Part 1 had to keep the column in the
  schema file too (removing it makes drizzle-kit generate the drop), so part 2's deploy is
  exactly "the same deploy that removes it from the schema". Avoiding it needs the schema change
  and the migration in two further deploys; the user chose to accept the moment instead.
- **Test-database cleanup:** the `refresh_tokens` step becomes `sessions where expires_at <
now()`: better-auth deletes an expired session only when it is read again. `user_dev` may
  delete from it (default privileges, #48).
- **Schema review** (user's calls), every table and column against the code:
  - dropped: `refresh_tokens` (now), `users.password_hash` (part 2);
  - `sessions.impersonated_by` kept: the admin plugin declares it; always null, impersonation's
    routes are off. The comment in `auth.ts` that said the column wasn't needed was wrong and
    is corrected; a test pins it;
  - `insight_snapshots.players_in_games`, `event_loop_delay_ms`, `memory_rss_mb` kept, though
    nothing reads them yet: for future Insights charts;
  - `games.rematch_of` parked for a design review (Open items);
  - kept for planned work: `games.bot_character_id` (#141), `verifications` (#18, #20),
    `accounts`' OAuth token columns and `users.image` (#135), `users.email_verified` (#18),
    `sessions.ip_address`/`user_agent` (#15's session list);
  - kept because better-auth requires them: `users.name`, `display_username`, the `updated_at`s.
- **Sign-out when the session can't be deleted** (corrects Step 89's follow-up): better-auth
  1.7 catches the failed delete, logs it (`error`, through our logger, so it is saved) and still
  removes both cookies, as `/auth/logout` did. The row stays until it runs out. No issue; a test
  pins the behaviour so an upgrade that changes it fails CI.
- **Tests that only proved old pieces gone are removed** (user's call): the `qc_access` /
  `qc_refresh` cookies, the old app origin, a bearer header next to the cookie,
  `X-QuickChess-Client`, `/ws-tickets`, the leftover-variable tests, "`admin_users` is gone".
  Kept and renamed, because they describe how sessions work today: a `Bearer` header with a real
  session token is not a session; a token in the sign-out body ends nothing. New: the database
  has exactly the eight tables in use; sign-out when the delete fails; `impersonated_by` empty
  and impersonation 404. `sqlClient` on the PGlite helper had no user since #161 and goes too.
- **Kept on purpose:** `bcrypt` (better-auth hashes through our `hashPassword`; its default is
  scrypt); the logger's redaction of `passwordHash` until the column is gone, and of
  `refreshToken`/`accessToken` for good (better-auth's account fields, Google's tokens after #135).
- **Docs:** architecture (tables), codebase map, test database (cleanup), production checklist
  (migrations must work with the running version; delete the old settings), AGENTS.md.
- **Outside this repository:** the E2E workflow still sets `JWT_SECRET`, `ACCESS_TOKEN_TTL` and
  `REFRESH_TOKEN_TTL` when it starts the backend (ignored: unknown settings are dropped); a small
  E2E change. On the production server: delete the same settings and `APP_ORIGINS` from `.env`.

## Step 91 — `users.password_hash` dropped: nothing of the old login is left (GitHub issue #137, part 2)

- **Migration `0012_drop_users_password_hash`** (drizzle-kit), with `passwordHash` removed from
  `users.ts` in the same PR.
- **The deploy's moment of errors is accepted** (user's call). The deploy migrates before it
  reloads, and the version still running (part 1) lists the column in its schema, which
  better-auth reads with `select()`. Between the migration and the reload (a second or two),
  requests that read `users` through better-auth fail with 500: sign-in, sign-up, admin calls and
  session reads that miss the 5-minute cookie cache. The reload itself interrupts the server
  briefly anyway, and every deploy ends the live games. _Not taken:_ two more deploys (remove the
  column from the schema without a migration, then generate the drop), which would avoid it at
  the cost of a schema and snapshot that disagree in between. Step 90's reasoning for the split
  was wrong (corrected there).
- **Rollback past this deploy** (only if it fails its health check): part 1's code reads the
  column, so sign-in stays broken until it is added back:
  `alter table users add column password_hash text;` (empty, as every value was). Written in the
  production checklist.
- **The logger no longer redacts `passwordHash`**: no field has that name any more. `password`
  (better-auth's `accounts.password`) and `params` (a failed query's values) stay.
- **New test:** every column in the database is in the schema files and the other way round
  (`tests/db/better-auth.test.ts`), so a column left behind by a removal, or a schema change
  without its migration, fails CI. Checked by putting `passwordHash` back in the schema without
  a migration: the test failed naming `users.password_hash`.
- **Outside this repository, done:** the E2E workflow no longer passes `JWT_SECRET` or the token
  lifetimes (QuickChess_E2E #44, PR #45).
- **Left on purpose:** `users.name`'s default `''`, whose comment mentions the old sign-up; a
  default is harmless and changing it is a separate migration.

## Step 92 — Bot characters: named opponents and playing styles (GitHub issue #141, part of #16)

Each level is now a named opponent with a style (`src/engine/characters.ts`), and levels 1–6 play
with that style (`src/engine/style.ts`). `GET /bots` lists the characters, `POST /games/bot`
takes `{ characterId }`, and the id is saved with the game (`bot_character_id`, which already
existed since migration 0009: no migration).

- **Characters are drafts** (user's call: "I draft, you approve"): Pip, Bramble, Juno, Ferris,
  Vera, Atlas, Orion, Zenith and Custom, with taglines and bios, agreed in the pull request before
  merging. Invented names; no real people or other products' characters.
- **The anchor is the engine's own choice, not its best line.** The issue said "among the moves
  within the level's tolerance of the best". At levels 1–6 the engine's `bestmove` already
  carries the level's deliberate mistakes (Skill Level, or UCI_Elo, which uses it inside); a
  band around the _best_ line would keep swapping those mistakes for near-best moves and make the
  weak characters much stronger than their level. So the band is around the engine's choice,
  above and below: the style changes how a character plays, not how well, and the calibration
  (#148) measures the result with the styles on.
  _Not taken:_ a band around the best line (as the issue worded it), for the reason above.
- **Tolerances** 60, 50, 40, 30, 20 and 15 cp for levels 1–6 (the issue's examples: 40 at
  Level 3, 15 at Level 6); levels 7–8 and Custom 0 (always the engine's choice: "style is
  cosmetic there"). 4 lines (MultiPV) inside the same think time.
- **The weights** are simple move features from chess.js (check, capture values, castling, a pawn
  pushed on a file next to the enemy king), computed in `game/chess-rules.ts` because the engine
  never imports chess.js. The anchor weighs 1.5 times an equally-styled alternative; no weight
  drops below 0.25, so a style tilts the choice without forbidding moves. Mates are never touched.
- **Seeded by the game id and the move token** (moves played + takebacks), FNV-1a + mulberry32:
  the same position in the same game gives the same move (testable, and a reconnect or retry
  doesn't change the bot's mind), different games vary.
- **Display name:** "Vera · Level 5" (the level stays visible until the frontend's character
  picker, frontend #127, shows the avatar and ≈Elo). The custom strength keeps
  "Stockfish · 1800". Games without a character (before this step, or created in tests without
  one) keep "Stockfish · Level N" and `characterId: null`.
- **`level` stays accepted** in `POST /games/bot` for one release and plays as that level's
  character, so the frontend on `main` and installed apps get the characters at once.
  `GET /bots` keeps `levels` next to `characters` for the same reason.
- **Tests:** characters (one per level, limits, tolerances), styles (never outside the
  tolerance, never a mate line, same seed → same move, styles tilt as described), move features,
  the bot loop (4 lines asked, the styled pick played; levels 7–8, Custom and no character play
  the engine's move with one line), `GET /bots`, `POST /games/bot { characterId }` for each
  character and the validation errors, and a finished game saved with its character id and shown
  in past games.
- **Left for later:** the frontend's avatars and picker (frontend #127); the calibration (#148,
  parked by the user); retiring `level` and `levels` once the frontend sends `characterId`.

## Step 93 — The client's real IP behind nginx: `TRUST_PROXY_HOPS` (GitHub issue #6)

Behind nginx every request and connection came from nginx's address, so the logs had no useful
IP and a per-IP limit (#5, and the WebSocket's) would have put every player in one bucket.

- **A required setting, `TRUST_PROXY_HOPS`** (a whole number, no default, Step 44): how many
  proxies in front of the server add to `X-Forwarded-For`. 1 in production (nginx), 0 locally
  and in the end-to-end tests (their HTTPS proxy passes headers on unchanged). Express's
  `trust proxy` is set to it (app.ts), so `req.ip` is the address nginx appends to
  `X-Forwarded-For`; entries further left are whatever the client sent and are never used.
  _Not taken:_ `trust proxy = true` (the leftmost entry: any client could choose its IP).
- **This reverses Step 42** (user's call): `TRUST_PROXY` was removed then because nothing needed
  it and it wasn't clear what it did. Now #5 needs it, and it comes back stricter: a hop count,
  never `true`.
- **The WebSocket gets the same IP** through `lib/client-ip.ts` (`getClientIp`): Express doesn't
  handle the upgrade request, so the helper applies Express's rule itself (the address
  `TRUST_PROXY_HOPS` steps back; a shorter list gives its first address). It is kept on the
  connection and added to every WebSocket log line. _Not taken:_ the `proxy-addr` package that
  Express uses inside, as a direct dependency (user's choice: a few lines of our own, with a test
  that they agree with `req.ip`); HTTP only, without the IP in WebSocket logs.
- **nginx** (docs/production-checklist.md): `X-Forwarded-For $proxy_add_x_forwarded_for`, plus
  `X-Forwarded-Proto` and `X-Real-IP` (user's choice: nginx's usual set; the server reads only
  `X-Forwarded-For`). Port 3000 must stay closed (Step 53): a client reaching Node directly could
  send any `X-Forwarded-For`.
- **Order of release:** `TRUST_PROXY_HOPS=1` goes into the server's `.env`, and
  `TRUST_PROXY_HOPS=0` into QuickChess_E2E's `e2e.yml`, before this is merged; without it the
  server doesn't start.
- **Tests:** `getClientIp` against Express's own `req.ip` on real requests (0–5 hops, one to
  three entries, spaces, IPv6), and that too many hops lets the client choose its IP; the request
  log's `ip` behind nginx and without the header; a WebSocket close log's `ip`; the setting's
  validation (0 allowed; negative, fractional, text refused). Each was checked to fail when its
  part of the code is removed.
- **Not done here:** the rate limits themselves (#5) and a per-IP WebSocket connection limit.

## Step 94 — No draw offers in games against the computer (GitHub issue #185, part of #16)

- **Removed, not tuned.** Step #61's bot answered a draw offer by an evaluation: it accepted only
  when it wasn't better and each side had at most 13 points of pieces. In almost every game that
  meant "declined", so the button promised something that didn't happen, and each offer cost an
  engine search. The maintainer chose to remove draws by agreement from bot games (frontend
  Quick-Chess/QuickChess_Frontend#171 removes the button).
- **Refused on the server too,** not just hidden: `offer_draw`, `accept_draw` and `decline_draw`
  in a bot game get `409 NO_DRAW_IN_BOT_GAME` and change nothing. The check comes after "is this
  an active game of yours" (a finished game answers as any finished game) and before the other
  draw rules (so it wins over `DRAW_TOO_EARLY`).
- **Automatic draws stay:** stalemate, threefold repetition, the 50-move rule, insufficient
  material and a flag against a lone king still end bot games as draws. Resign ends a game the
  player wants out of.
- **Deleted:** `game/bot-draw.ts` and its tests, and the bot loop's draw-answer queue and
  declined-offer memory (the bot's move no longer waits for an answer). `game.drawOffer` stays in
  the game object for human games; in bot games it is always `null`.

## Step 95 — Bot monitoring: logs, engine health and admin numbers (GitHub issue #95, part of #16)

- **One info line per bot move** (`bot move searched`): strength, queue wait, search time, depth and
  nodes, never the position or moves (not needed, and they make logs large). The UCI parser now
  reads `nodes` for it. A wait over 1 s is also a warning: the sign that the engine pool is too
  small. Log fields are named `botLevel`, not `level`: the logger reserves `level` for the log
  level and dropped it (that also fixes `bot game created`, which had lost its level).
- **Readiness reports the engine but never fails on it.** `/health/ready` adds `engine` (`off`,
  `ready`, `degraded`, `unavailable`) and `engineVersion`; it stays 200 when only the engine is
  down, because games between people still work and the deploy must not roll back for it. Bot
  creation already answers `BOT_UNAVAILABLE` then.
- **Live numbers in memory, numbers over days from the saved games.** `/admin/live` gets `bots`
  (engine, queue, the last 5 minutes' wait and search average and p95, bot games started and
  aborted in the last 24 hours), counted from the game events like the rest of that page: they
  start again at a restart. The product numbers (games per character and level, completion and
  abort rates, hints and takebacks per game, Assisted share) come from the `games` table through a
  new `GET /admin/bots?range=7d|30d`, so they survive restarts and need no new table.
- **"Today" is the last 24 hours,** not a calendar day: no time zone on the server's side, and it
  can't reset to zero at midnight. `/admin/bots` days follow the admin's `utcOffset`, like the logs.
- **Admin only.** The maintainer chose to keep the bot numbers off Insights (which every signed-in
  player sees). Counts only, never a player id or name.
- **Aborts:** an engine failure is an `error` log; an opening move never played stays `info` (the
  player's doing, not a fault). Both are counted by cause.
- **Not done here:** the screens. The admin area in the app is frontend #153; the bot numbers get a
  frontend issue of their own on top of it. Alerts use these fields (#76).

## Step 96 — Sign-in and sign-up limits per IP address (GitHub issue #5)

Nothing stopped a script from trying passwords or creating accounts as fast as it could. #6
(Step 93) made the client's address known behind nginx; this adds the limits.

- **better-auth's own limiter** on its routes, per IP address and route, in this server's memory
  (a restart forgets the counts): sign-in `RATE_LIMIT_SIGN_IN` (default 10, the issue's value) on each sign-in
  route with a 15-minute window, sign-up `RATE_LIMIT_SIGN_UP` (default 5) with a 1-hour window;
  its default of 100 with a 10-second window on every other `/api/auth` route. A window runs
  from the last allowed request, so a count starts again only after a whole window without one:
  slow guessing still adds up. Optional settings with defaults (user's choice),
  so the end-to-end tests can set them high: all their browsers share one address. `enabled: true` is set
  because its default depends on `NODE_ENV`. _Not taken:_ its `database` storage (a table and a
  migration).
- **The address: `X-Real-IP`** (`advanced.ipAddress.ipAddressHeaders`). better-auth sees only
  headers, never Express's `req.ip`; nginx sets `X-Real-IP` to the address that connected to it,
  replacing what the client sent. The production checklist now requires it. Without it (your
  machine, the end-to-end tests) every client shares one count per route.
- **Its 429 is better-auth's own:** `{ message }` and `X-Retry-After`, no `code`. Its limiter
  answers before any hook runs, so it can't be changed there. The request log has its warn line
  and the Insights numbers count it (every HTTP 429). The frontend doesn't yet show a proper
  message for an error without `code` (a frontend issue).
- **CORS exposes `Retry-After` and `X-Retry-After`** (user's choice): the website and the API are
  different origins, and browsers hide other response headers from page JavaScript unless
  listed. Before this, the website couldn't read the wait time in production (also `BOT_BUSY`'s
  `Retry-After`); on your machine the dev server's proxy made them readable. Reading
  `X-Retry-After` and errors without a `code` in the frontend is Quick-Chess/QuickChess_Frontend#177.
- **Moved to their own issues** (user's choice): a per-account sign-in limit; a limit on creating
  games (`POST /games`); a limit on starting bot games (`POST /games/bot`, which keeps its 30 per
  hour from #62 here); a general rate-limit middleware for routes outside better-auth, and where
  to use it.
- **Tests:** `tests/support/request.ts` gives every request its own `X-Real-IP`, so the limits
  keep their default values in the tests and a file's sign-ins don't add up; a test about the
  limits sets one address itself. `tests/integration/http/auth-rate-limit.test.ts`: the 6th
  sign-up and the 11th sign-in from one address → 429 (better-auth's body, `X-Retry-After`);
  another address and the email route have their own counts; the count starts again a whole
  window after the last allowed request, and slow requests still add up; the 429 is in the
  request log and the Insights numbers; `app.test.ts` checks the exposed headers. Each was
  checked to fail with the limiter off, with another IP header, and without the exposed headers.
- **Settings, defaults and the E2E run:** the settings stay; E2E sets both to 1000 in `e2e.yml`.
- **Live check** (port 3100, default limits): five invalid sign-ups from one address → 400, the
  sixth → 429 with `X-Retry-After: 3600`, another address → 400; 10 wrong sign-ins → 401, the
  11th → 429 (`X-Retry-After: 900`), email sign-in from the same address → 401 (its own count);
  `Access-Control-Expose-Headers` lists the three headers; get-session → 200; the full game
  script passed; no error in the log.

## Step 97 — Live games for their players only; routes closed by default (GitHub issue #188)

- **`GET /games/:id` needs a session and a seat.** It was public (Step 1: "anyone with the id may
  look, future spectating"): anyone with a game's id, signed in or not, could follow it live, and
  no screen used it. Now it is for the game's players only: its creator while it waits, White and
  Black once it's played (in a bot game, its one person), with `yourColor` like create and join.
  Spectating is not a feature, and nothing is kept for it.
- **Anyone else gets `404 GAME_NOT_FOUND`**, the same answer as an id with no live game, so an id
  tells nobody else that a game exists. Admins too: no special access (a separate admin view with
  an audit record can come later if support needs one). _Not taken:_ `403 NOT_A_PLAYER` for a
  non-player, which says the game exists.
- **One rule everywhere** (user's choice): the 404 is in `verifyPlayerInGame` itself, so cancelling
  someone else's game (`DELETE`) and connecting to the game WebSocket (`4404`) give the same
  answer. `NOT_A_PLAYER` (403) and the close code `4403` are gone: nothing used them any more.
  _Not taken:_ the 404 only on the read and the WebSocket, keeping 403 for the cancel (two codes
  for one rule).
- **Joining is unchanged** (user's choice): anyone signed in with the link may take the empty
  seat; a game already being played answers `409 GAME_FULL`. That answer tells someone holding
  the link that the game is being played (nothing else: no players, moves or clocks), which is
  accepted: the link was theirs a moment earlier, and the message tells a late invitee what
  happened. _Not taken:_ 404 for a full game too (the invitee would read "No live game" for a game
  that is being played).
- **Routes are closed by default.** `requirePlayer` was added route by route, so a route that
  forgot it was public with no error and no test. It now guards the whole `/games`, `/me` and
  `/insights` routers (`router.use`), like `requireAdmin` on `/admin`. A test walks every route
  registered on the root router and sends it a request without a session: each answers `401`
  unless it is on the test's public list (`GET /health`, `/health/ready`, `/app/version`,
  `/bots`); `/admin/*` answers `401 ADMIN_LOGIN_REQUIRED`. Adding a public route means editing
  that list, which shows in review. `/api/auth/*` is better-auth's, mounted in `app.ts`, with its
  own rules. Express doesn't publish its routes: the test reads its router's fields, and checks
  that it found routes at all, so a change there fails loudly instead of passing empty.
- **Unchanged:** past games (already the two players only), the computer-seat checks (#166), the
  frontend (it never read `GET /games/:id`; it already treats `4404` as "not live" and opens past
  games). Its `4403` handling is now unused (a frontend issue).
- **The E2E order** (user's choice): Quick-Chess/QuickChess_E2E#51 first makes three tests pass on
  the backend before and after this (the creator reads the game; the cancel accepts 403 or 404 and
  the WebSocket 4403 or 4404); a follow-up there asserts only the new answers once this is merged.
- **Tests:** `tests/integration/http/routes.test.ts` lists the root router's routes and sends each
  one a request without a session (401, `ADMIN_LOGIN_REQUIRED` under `/admin`; the public list
  answers), and checks that it found routes and that every public entry exists. `games.test.ts`:
  signed out (the same 401 for a game and for no game), signed in elsewhere
  (`SIGNED_IN_ELSEWHERE`), banned, the creator while it waits, White and Black, a stranger and an
  admin (404 with the same body as an unknown id, apart from `requestId`), cancelled and finished
  games (404; past games then has it), malformed ids, a stranger's cancel (404, the game stays).
  `bots.test.ts`: a bot game's person reads it, anyone else gets 404. `ws.test.ts`: a stranger
  is closed with 4404 and sent nothing, for a waiting and a played game. The unit tests of
  moves, resign, cancel, hints and takebacks expect 404 for a non-player. Mutation checks: a new
  route without a guard, the `/games` router guard removed, and the seat check skipped each
  make tests fail.
- **Live check** (port 3100): signed out → `401 MISSING_TOKEN`; the creator → 200 with `yourColor`;
  a stranger → 404 with the same body as an unknown id (apart from `requestId`); malformed → 400;
  a stranger's cancel → 404; the WebSocket closes a stranger with 4404 and sends no `game_state`,
  waiting or active; join by link → 200, then White and Black read their own colour; a stranger
  joining the full game → `409 GAME_FULL`; `/me`, `/me/games`, `/insights/summary`, `POST /games`
  and join signed out → 401; `/health`, `/app/version`, `/bots` → 200; the full game script and
  the E2E games and WebSocket specs (with #51's changes) passed; no error in the log.

## Step 98 — better-auth leftovers (GitHub issue #198, epic #138)

- **`cookie` removed from the dependencies:** it came in with the old cookie-session code, and
  nothing has imported it since better-auth reads its own cookies.
- **Open items updated:** sign-in attempts are limited per IP address since Step 96 (a
  per-account limit is #191), and "sign out everywhere" is #15.
- A review of both repositories found nothing else of the old login: no JWT, refresh or bearer
  tokens, WebSocket tickets, `admin_users`, `password_hash`, old `/auth/*` routes or temporary
  code. `bcrypt` stays (better-auth checks the existing passwords with it), and so do
  `accounts.refresh_token` (better-auth's, for Google sign-in) and `sessions.impersonated_by`
  (the admin plugin's, Step 90).

## Step 99 — A request limit for our own routes; no limit on starting bot games (GitHub issues #189, #195)

better-auth limits its own routes (Step 96). Our routes only had `limitPerPlayer`, which counts
signed-in players and so can't limit a route without a session.

- **`limitRequests({ limit, windowMs, key: 'ip' | 'player', message? })`**
  (`src/middlewares/limit-requests.ts`) replaces `limitPerPlayer`. `'ip'` counts by `req.ip`
  (the client's address behind nginx, Step 93); `'player'` by the signed-in player (after
  `requirePlayer`). A fixed window per key, as before. Over the limit: `429 RATE_LIMITED`
  (`TooManyRequestsError`) with `Retry-After`; the code the frontend already handles.
- **Each call has its own counts:** routes given the same middleware share one count (Insights'
  two routes), and `router.use(limitRequests(…))` covers a whole router.
- **The name** starts with a verb, like the project's other functions, and doesn't read as
  better-auth's `rateLimit` setting. _Alternative:_ `rateLimit`, as the issue wrote it.
- **Expired counts are deleted once per window; there is no cap** on how many are kept (user's
  call). A cap only matters for a flood from many addresses, which is to be stopped in front of
  the backend (nginx's `limit_req` now, a load balancer later), and no route is limited per
  address yet (#190). _Alternatives:_ a cap that drops the oldest count (a flood could reset a
  real client's count), or one that refuses new addresses (a flood would lock new users out).
  Not listed under Open items (user's call).
- **Open items:** "no rate limiting on HTTP" now says what is left (creating games, #190); "no
  per-IP WebSocket limit until the client IP reaches Node" removed (user's call; #6 is done).
- **Insights keeps its limit:** 30 requests a minute per player, one count for both routes.
- **No limit on starting bot games** (#195, decided 26 Dec 2026): the 30 an hour from #62 is
  removed. One bot game at a time per player (`409 BOT_GAME_LIMIT`) and `MAX_BOT_GAMES`
  (`503 BOT_BUSY`) protect the engine. The frontend's text for that 429 is removed in its own
  issue (Quick-Chess/QuickChess_Frontend#178).
- **Not done here:** which routes get a limit, nginx's `limit_req` (#190); a per-account sign-in
  limit (#191). The test helper still sets only `X-Real-IP`, not `X-Forwarded-For`: every
  request's `req.ip` is the same in tests, which matters once #190 limits a route per address.
- **Live check** (port 3100): 15 `/insights/summary` + 15 `/insights/trends` → all 200 (one
  count); the 31st → `429 RATE_LIMITED`, `Retry-After: 60`; another player at the same time → 200.
  A full game played. Bot games are off locally, so starting more than 30 is checked by the tests.
- **Tests:** `tests/unit/middlewares/limit-requests.test.ts`, real requests to a small Express app
  (`trust proxy` 1, the real error handler, the clock moved with `Date.now`): per player and per
  address (a client's own `X-Forwarded-For` entries don't change its count), `Retry-After`, a new
  window, shared and separate counts, `router.use`, a custom message, the cleanup (only expired
  counts, only after a window), and `key: 'player'` without a player → 500. Each was checked to
  fail with the cleanup, the address key, `Retry-After` or the new window broken. The old
  cleanup test in `leftovers.test.ts` moved there. `bots.test.ts`: 31 bot games in a row → all
  201 (#195). Insights' 429 test is unchanged.

## Step 100 — Public games, part 1: watching live (GitHub issue #201, epic #203)

Decided by the maintainer on 26 Dec 2026 (the decisions in full are in #203).

- **Public or private, chosen at creation, never changed.** `visibility` on `POST /games` and
  `POST /games/bot`, default `private`. One setting for watching live now and for the saved game
  later (#202). _Alternatives:_ two settings (spectators, saved visibility); changing it later.
  Both refused: one clear choice that can't surprise the other player.
- **This replaces part of Step 97 (#188)** ("spectating is not a feature"). Private games keep
  every #188 rule except one: someone who isn't a player of a private game **being played** gets
  `403 GAME_PRIVATE` (WebSocket `4403`), not `404`. That tells them a game exists with that id:
  the maintainer's choice, for a clearer message. A waiting game shows anyone signed in a preview
  (creator, colour, time control, `canJoin`, `canWatch`), never moves or clocks: the link was
  shared to invite someone.
- **One connection per user per game, one role.** Spectators use the players' WebSocket
  (`/ws/games/<id>`), with `role` in `game_state`. A spectator who takes the empty seat keeps
  the connection: the server switches it to a player's when the join's game update reaches the
  WebSocket layer (`promoteSeatedSpectators`). _Alternative:_ a separate spectator socket, or
  reconnecting after the join; refused (two sockets, a gap in updates).
- **Spectators see what players see**, from the same `game_state`; a player's absence is
  `disconnectMsLeft`, so spectators get no `opponent_presence` (it means "your opponent"). Hint
  answers go only to the asking connection, as before; a spectator's actions get `NOT_A_PLAYER`
  and the connection stays open. No delay: games aren't rated yet.
- **The count, not the names.** `spectators` in every game view (`services/spectator-counts.ts`,
  kept by the WebSocket layer), and a `spectators` message when it changes, at once and then at
  most every 2 seconds per game, so a crowd doesn't flood the players. Each user counts once,
  however many tabs. `playerIdsInGames` (online now, the admin's players in games) counts
  players only; `/admin/live` adds `spectators` and `games.publicGames`.
- **`MAX_SPECTATORS_PER_GAME`, default 50** (3 in the tests). The players and a watcher's next
  tab are never refused. Spectator connections count toward `WS_MAX_CONNECTIONS_PER_PLAYER`.
- **Signed-in users only**: every route still needs a session; the route inventory test is
  unchanged. Admins have no special access.
- **Not here: one game per player for spectators** (#175, merged first as Step 101): a
  player who has a game watching another. A follow-up PR, the maintainer's call: Step 102.
- **E2E order:** Quick-Chess/QuickChess_E2E#59 made the stranger tests accept the old and the new
  answers first; the spectator tests (#57) keep only the new ones.
- **Tests:** `ws-spectators.test.ts` (private `4403`, the spectator's state and count, actions
  refused, two tabs counted once, the limit, joining on the same connection and the race, cancel,
  the end, the 2-second pace); `ws-bot.test.ts` (a spectator of a public bot game never gets the
  hint); `games.test.ts` and `bots.test.ts` (every `GET /games/:id` row, `visibility`
  validation); `game-rooms.test.ts`; `env.test.ts`. Breaking the spectator guard, the seat
  switch or the limit each made tests fail.

## Step 101 — One game per player; one set of checks before a seat is taken (GitHub issue #175)

A player could hold any number of games (only one live bot game, `BOT_GAME_LIMIT`). Old waiting
links stayed open while the player played elsewhere, and after a sign-in on another device the
app couldn't take the player to "their" game (frontend #163).

- **One game per player:** waiting for an opponent or being played, against a person or the
  computer. Creating, starting a bot game or joining while you have one → `409 GAME_IN_PROGRESS`,
  `details: { gameId, status: 'waiting' | 'active' }` (the frontend leads the player to it).
  The player's game is never cancelled for them. _Alternatives:_ two codes
  (`WAITING_GAME_EXISTS`, `LIVE_GAME_EXISTS`) as frontend #163 first planned; one code with
  `status` says the same (user's call). An automatic cancel of the waiting game, and
  `endCurrentGame: true` (resign the live game and go on), were dropped earlier (25 Dec 2026).
- **Two pure rule functions, `src/services/game-eligibility.ts`** (user's call, after the review):
  `createGameEligibility(currentGame)` (another game → `GAME_IN_PROGRESS`) and
  `joinGameEligibility(game, playerId, currentGame)` → `{ kind: 'rejoin' }` or
  `{ kind: 'take-seat', color }`, or throws. `games.service.ts` passes `findCurrentGameOf` and
  applies the answer in the same synchronous step (no `await` in between, so two requests can't
  both pass). **Creating** (a game or a bot game): a real player, `GAME_IN_PROGRESS`, then
  `503 TOO_MANY_LIVE_GAMES` (bot games then `BOT_BUSY`). **Joining:** already in this game →
  `'rejoin'` (the creator's own link, a refresh, another tab or device); another game →
  `GAME_IN_PROGRESS`; both seats taken → `409 GAME_FULL`; otherwise the empty seat. "Already in"
  comes first, so a player's own game never blocks them; your own game comes before `GAME_FULL`
  and the server's limit, so a player who has one is told where it is (user's call; #175's
  "second round" put `GAME_FULL` first). _Alternatives:_ one `checkCanTakeSeat(player, game?)`
  for both (the first version of this PR; two functions read more simply); one `takeSeat` that
  also assigns the seat (more change for the same rules).
- **`GAME_FULL` means both seats taken** (it was "not waiting"): the same games, since a game with
  two players is active and a finished game has left memory (#177).
- **`BOT_GAME_LIMIT` removed**; `findActiveBotGameOf` replaced by `findCurrentGameOf` (any game of
  the player, deadlines checked first).
- **A full server is `TOO_MANY_LIVE_GAMES` for bot games too** (user's call, kept after the
  review): the same check as for any create, before `BOT_BUSY`. `BOT_BUSY` (with `Retry-After: 30`) is now only
  `MAX_BOT_GAMES`. The bot page counts down only for `BOT_BUSY`, so on a full server it shows the
  message without a countdown (noted on Quick-Chess/QuickChess_Frontend#183). _Alternative:_
  the limit beside each create, which kept `BOT_BUSY` for bot games.
- **`GET /me/games` (a list) → `GET /me/game`: one game or `null`** (user's call). The list could
  only hold one game now. _Alternative:_ keep the list (no frontend change).
- **Order, because each repository's End-to-end check runs the others' `main`:**
  Quick-Chess/QuickChess_E2E#61 (own accounts per test, tests for before and after; three
  browser tests on hold) → this → Quick-Chess/QuickChess_Frontend#183 (`/me/game` and
  `GAME_IN_PROGRESS` on the website, right after this deploys: until then the lobby's list and
  the bot page's Continue are hidden) → Quick-Chess/QuickChess_E2E#62 (the new answers, the three
  tests back on) → Quick-Chess/QuickChess_Frontend#163 (the popup, opening your game after
  sign-in).
- **Live check** (port 3100, four new players): create → 201, create again → `409 GAME_IN_PROGRESS`
  (`waiting`, its id); opening your own link → 200; a player with a waiting game joining another
  → 409 (`waiting`); joining → active; the creator creating and the joiner joining elsewhere →
  409 (`active`); the joiner opening the game again → 200; a fourth player → `409 GAME_FULL`;
  `/me/game` → the active game, the waiting game (`opponent: null`), `null`; `/me/games` → 404;
  cancel, then create again → 201. A full game played (Fool's mate). No errors in the log. Bot
  games are off locally, so they are checked by the tests.
- **Tests:** `tests/unit/services/one-game-per-player.test.ts` (19): create, bot game and join
  while you have a game, waiting or being played, against a person or the computer → 409 with
  its id and status, nothing created and your game untouched; your own link → unchanged; a full
  game → `GAME_FULL`, but your own game is named first; a bot game is never joinable; the server
  limit for create and bot games, after your own game, while joining still works; `BOT_BUSY`
  at `MAX_BOT_GAMES`; free again after a resignation, a cancel, the creator's away minute or a
  missed first move (the last two before their timers run). Each was checked to fail with "already
  in" moved after the other-game check, the server limit moved first, or the deadlines left
  unchecked. `game-eligibility.test.ts` (8): the two rule functions alone, the join's four steps
  in order (each checked to fail with `GAME_FULL` moved first or "rejoin" moved after the
  other-game check), and that they change nothing. `games.service.test.ts`: `getCurrentGameOf` (waiting, played, none); two tests that
  gave one player two games now use two. HTTP: `games.test.ts` (the 409 for create and join, both
  games untouched, free again after the end), `auth.test.ts` and `past-games.test.ts`
  (`/me/game`: the game, `null`, 401, `/me/games` → 404), `bots.test.ts` (`GAME_IN_PROGRESS` for
  a bot game and for a game against a person, `TOO_MANY_LIVE_GAMES` without `Retry-After` on a
  full server, `/me/game` with its bot).

## Step 102 — One game per player: no watching another game while you have one (GitHub issue #207)

- **The rule:** someone with a game of their own (waiting or being played, against a person or
  the computer) may not watch another. Step 100 left it out; #175's review made it a follow-up.
- **`watchGameEligibility(currentGame)`** in `services/game-eligibility.ts`, a pure rule beside
  the create and join rules: `409 GAME_IN_PROGRESS` with `details: { gameId, status }` of
  their game. `readGameAccess` (`GET /games/:id`) and `verifyConnectAllowed` (the WebSocket)
  call it after "a player in this game" and before the private check, the same order as a
  join: they hear where their game is first.
- **WebSocket `4431` ("You are playing another game"):** a new code, so the app can lead to the
  player's game instead of showing "private" or "full". Don't reconnect.
- **Watching, then taking a seat elsewhere:** a new `seat-taken` event (`game-events.ts`),
  emitted when a game is created (against a person or the computer, `addWaitingGame`) and when
  a seat is taken by a join. The WebSocket layer closes that player's spectator connections to
  other games with `4431`; leaving the room drops the count. Their connections to the game
  they sat down in stay: a spectator who took its empty seat plays on that connection (Step
  100). _Not taken:_ emitting `game-updated` on creation (the bot loop, hints and monitoring
  listen to it).
- **Free again** once their game is over or cancelled: the rule reads the current game, as
  creating does.
- **Tests:** unit (the rule), HTTP (`games.test.ts`: 409 at a waiting and at a played public
  game, their own and the others' games still open, free after a cancel), WebSocket
  (`ws-spectators.test.ts`: 4431 on connect, not counted; 4431 after create, join and a bot
  game, the count drops; the seat in the watched game keeps the connection; free after a
  cancel). Removing each check, or closing the watched game's connection too, fails them.
- **Frontend:** the popup for `GAME_IN_PROGRESS` and `4431` is Quick-Chess/QuickChess_Frontend#163.

## Step 103 — Public games, part 2: saved visibility, public replays and player profiles (GitHub issue #202, epic #203)

- **`games.visibility`** (migration `0013_public_games`): `text NOT NULL DEFAULT 'private'` with a
  check (`'public'` or `'private'`); games saved before are private. `saveFinishedGame` writes the
  live game's visibility; no route changes it.
- **Indexes, from `EXPLAIN`:** two partial indexes, `(white_user_id, ended_at DESC, id DESC)` and
  the same for `black_user_id`, `WHERE visibility = 'public'`. The profile list runs one query per
  seat (each a range on its index, keyset in the index condition) and merges them, instead of one
  `OR` query that can't walk an index in order. A player never sits on both sides of one game, so
  nothing repeats. `tests/db/public-games.test.ts` seeds 2,000 games and checks the plan uses
  the index; with few rows per player Postgres may add a small sort after a bitmap scan.
- **Keyset paging:** `nextCursor` is base64url of "<endedAt ISO>|<id>", opaque to the app; one row
  more than asked tells whether there is a next page.
- **`GET /public-games/:id` for a player of the game,** public or private: `200` with
  `youPlayed: true`, so a link to your own private game leads to your Past games instead of a 404. Anyone else: a private game is `404 GAME_NOT_FOUND`, like no game. No analysis here.
  The issue asked for "the position after each move": the app already works positions out from
  the moves for Past games, so the replay sends the same moves and no positions.
- **Profile stats:** `{ human, bot }`, each `{ played, wins, losses, draws }`, the two records of
  `GET /me/stats` (#62 keeps them apart, never mixed), instead of the issue's single
  `{ games, wins, losses, draws }`. Private games count, as numbers only.
- **Who has a profile:** an account that exists and isn't banned now (a ban past its end date
  no longer hides it). Read through better-auth's adapter (lowercase username). In a replay or a
  list, `profile` is the username to link to, from the stored user id, never the display name;
  `null` for the computer, a banned account or a missing one. Account deletion (#17) isn't built:
  a deleted account will read as missing.
- **One limit for all three routes:** 60 requests a minute per player (`limitRequests`, #189).
- **Logs:** `public game opened` at `info` (the logger has no `debug` level), with `youPlayed`.
- **Rollout:** apply the migration to production before the deploy, and by hand to the shared
  test database before this PR's End-to-end check can pass.

## Step 104 — Past games return each game's visibility (GitHub issue #210)

- `/me/past-games` and `/me/past-games/:id` gain `visibility`, for frontend #182's Public and
  Private badges. Read through `getVisibilityOf` (the column is text; anything but `public`
  reads as `private`), shared with `GET /public-games/:id`. Games saved before #202 are private,
  the column's default. No migration, no filter by visibility.

## Step 105 — Delete my account (GitHub issue #17)

Built on better-auth's own route, `POST /api/auth/delete-user` (epic #138, Phase 2), with our
checks and steps in its `beforeDelete` (`auth.ts`, `services/account-deletion.service.ts`). Data
export moved out of #17 into GitHub issue #213.

**Changed from #17's text** (decided while planning this step, 27 Dec 2026):

- **No password** (#17's acceptance criterion asked for it). A signed-in player deletes after a
  confirmation in the app. better-auth asks for nothing only if the session is under a day old
  (`freshAge`, counted from sign-in, not renewed by use); `SESSION.freshAge: 0` turns that check
  off, so a session of any age may delete. The cost: anyone using a device left signed in can
  delete the account, which can't be undone. _For the reviewer to decide:_ keep `0`, or go back
  to better-auth's default (one day: a player signed in for longer gets `400 SESSION_EXPIRED`
  and must sign in again first; one line in `auth.ts`, and the app explains it). `freshAge` also
  guards `/list-sessions` (switched off) and `/unlink-account` (no linked accounts yet).
- **A game refuses the deletion; nothing is ended for the player** (#17's design ended their live
  and waiting games first). Any game in memory (waiting, against a person or the computer) →
  `409 GAME_IN_PROGRESS` with `{ gameId, status }`, the code creating a game already uses (not
  #17's `IN_LIVE_GAME`), so the app can lead the player to it. So no save is started by the
  deletion itself.
- **Admins can't delete their account** (`403 ADMIN_CANNOT_BE_DELETED`): the default admin would
  be created again from `ADMIN_*` in `.env` at the next start (every deploy), so it wouldn't
  stay deleted.
- **The safety net covers games against people only.** A game against the computer whose save
  finds the account gone is not saved: the deletion removes such games anyway.

**Order** (changed in review, below):

1. `beforeDelete`: the refusals above (`findDeletionRefusal`), returned as `{ status, code,
message, details }` and thrown as better-auth's `APIError`: anything else thrown there would
   be a `500`.
2. `beforeDelete`: `prepareGamesDetach`: `waitForGameSaves` (a game that ended a moment before
   the request is out of memory but may still be saving; without the wait it would keep the real
   username), then `findGamesToDetach` notes the ids of the account's saved games, by kind and
   side, while they still point at it. Nothing is changed.
3. better-auth deletes the user's sessions, accounts and user row in one transaction
   (`internalAdapter.deleteUser`); `games.*_user_id` are set null. Its session delete hook runs
   for each session after the commit and finds the user gone (`null`): reason `account_deleted`,
   so the WebSockets close at once with `4409 Account deleted` (it can only be watching someone's
   public game) and the WebSocket refuses the cookie from then on. Then it clears the cookies.
4. `afterDelete`: logs `account deleted` (the user id only), then `detachPreparedGames`:
   `detachGames` in one transaction, by game id: the games against the computer deleted (moves by
   cascade), `Deleted player` on the account's side in games against people.

**Changed in review** (PR #214, Animesh's comment, 27 Dec 2026):

- **A failed deletion left the account half-deleted.** The first version ended the sessions and
  ran `detachSavedGamesOf` (its own transaction) in `beforeDelete`, before better-auth deleted the
  user in a separate one. A failure in between (database error, lost connection) answered `500`
  with the account still there but its computer games deleted, "Deleted player" in its other
  games and every session ended, none of it reversible. Now nothing changes before better-auth's
  transaction: `beforeDelete` only reads the game ids, `afterDelete` changes the games by id (the
  user ids are already cleared then). Considered and not done: one transaction for both. better-
  auth's transaction runs on its own adapter and our repository on its own Drizzle connection;
  joining them would mean adding `games` to better-auth's adapter schema or using its internal
  transaction, which its updates could break.
- **If `afterDelete`'s detach fails** the account is already deleted, so `detachPreparedGames`
  never throws: it logs `saved games not detached from a deleted account` (`error`, with the
  game ids) and the answer stays `200`. What is left: the games keep the real username with the
  user id cleared, the computer games stay saved; fixed by hand from the log. A `500` would tell
  the player the deletion failed when it didn't.
- **The session loop is gone.** The first version listed and deleted the sessions itself through
  `self.auth?.$context` (optional chaining: a missing instance would have skipped it without a
  word), only to announce the reason `account_deleted`. Its comment said the database would
  otherwise delete the session rows without better-auth's session hook: **that was wrong.**
  better-auth's `deleteUser` deletes the sessions itself through `deleteManyWithHooks`, in its
  transaction, and runs the session delete hook for each one after the commit. The reviewer's
  fix (throw when the instance is missing) rested on the same assumption. Now the session hook
  gives `account_deleted` when the user is gone (`findUserById` → `null`, only possible after the
  commit; an unknown adapter is not taken as "gone"), the same way it finds `banned`. So the
  sessions end only if the deletion succeeds, and `beforeDelete` no longer needs the instance.
- **Parked:** a game created during the deletion request, or with a copied cookie within the
  5-minute cache: GitHub issue #215 (low priority).

**Kept for the opponents:** games against people, with their results and records, and their
visibility. Public ones stay public with `Deleted player` (no id, no profile link, no way to find
the person's other games): to be discussed in GitHub issue #212, which is closed with no change
if that is kept. "Deleted player" can't be a real username (usernames have no spaces), so no
reserved-name rule is needed.

**The 5-minute gap is accepted.** `requirePlayer` trusts better-auth's 5-minute signed cookie copy
(Step 80), so for up to 5 minutes an open tab of the deleted account can still create or join a
game (or start one against the computer). Nobody can play it: the WebSocket reads the database
and closes with `4401`. It ends on its timers, and its save hits the foreign key:
`insertFinishedGameSafely` (`game-records.service.ts`) then saves a game against a person with
that side's id empty and `Deleted player`, and drops a game against the computer. Considered and
not done: reading the session from the database on `POST /games`, `/games/:id/join` and
`/games/bot` (one more query per game started, for a case that only wastes an opponent's minute).

**Not done here:** no confirmation email (transactional emails are GitHub issue #134); no grace
period (#17: immediate). Logs about the account are kept until the log retention (#47); DPDP
retention is #17's open decision 2. No migration.

**Live check** (port 3099, better-auth and repositories in memory, fake engine): refused with a
waiting game, a game against a person and one against the computer (`409`, right `gameId` and
`status`), refused for the admin (`403`); deleted with `{}` (no password) → `200`, cookies
cleared, a spectator socket closed `4409 Account deleted`; the game against a person kept with
`Deleted player` (A's past games and the public replay show it, no profile link), the game
against the computer gone, the profile `404`; the old cookie: `GET /me` still `200` (the accepted
5-minute gap), the WebSocket `4401`; the username and email free for a new sign-up. After the
review: better-auth's user delete made to fail once (after `beforeDelete`) → `500`, the spectator
socket still open, the saved games unchanged, the session still accepted by a new WebSocket; the
next attempt deleted. The detach made to fail once → `200`, the account gone, the computer game
left and the error logged with its id.

**Tests:** `tests/integration/http/delete-account.test.ts` (in memory): deleted with `{}` (the
account, its sessions, the cookies), a session signed in two days ago still deletes (`freshAge`),
sessions end as `account_deleted`, the saved games (computer games gone, "Deleted player", public
stays public, other games untouched), a save still running is awaited (a repository that holds
its insert), the log line has the user id and no email, the username and email are free again;
refused for an admin and for a waiting game, a game against a person (both players) and one
against the computer, with the account and session intact; deletable once the game is over;
`401` without a session; the email callback is off even with a valid token.
`ws-spectators.test.ts`: a spectator who deletes is closed `4409 Account deleted` (the players see
the count drop), and the old cookie gets `4401`. `game-records.service.test.ts`: the safety net
(one side, both sides in turn, a computer game not saved, no endless retry, another foreign key
not retried). On Postgres (`tests/db/`): `account-deletion.test.ts` (the rows that go by cascade,
"Deleted player" with the id cleared by `set null`, the opponent's record, past games, replay and
profile, a refusal leaves every row); `game-records.test.ts`: a game whose account is gone is saved
as "Deleted player", a computer game isn't, and "a failed save is logged, not thrown" now fails a
save with a clock value the column can't hold (its old way, a missing account, is now saved).
Each part was broken on purpose once (no wait for saves, `freshAge` default, sessions not ended
first, admin not refused, computer games kept, no safety net, computer games saved, the callback
on): a test failed every time. **After the review** (the session loop and its check gone):
`delete-account.test.ts`: better-auth's user delete made to fail after `beforeDelete` → `500`,
the account, session and saved games unchanged and no session ended, then a retry deletes (one
`account_deleted`); the games are still unchanged when better-auth deletes the user; a failing
detach → `200`, the account gone, an `error` log with `botGameIds`/`whiteGameIds`/
`blackGameIds` and the user id; a session deleted while its user exists keeps `ended`.
`tests/db/account-deletion.test.ts`: a trigger makes the `users` delete fail inside
better-auth's transaction → every row stays (user, password account, session, the games and
their moves), then the next attempt deletes as usual. Broken on purpose once each (the games
changed in `beforeDelete`, a failed detach thrown, no `account_deleted` in the session hook,
every ended session taken as `account_deleted`, the Postgres detach skipping the computer games,
the Postgres note missing the games as black): a test failed every time.

## Step 106 — One GameManager for live games, and clearer names (GitHub issue #217, part 1 of 4)

**What:** `services/games.service.ts` (module-level maps and functions) became `services/game-manager.ts`: a `GameManager` class whose one instance, `gameManager`, owns the only map of live games, the deadline timers and the counters. Every action is a method (`createGame`, `joinAsPlayer`, `makeMove`, `resign`, `offerDraw`, …). Functions that only read a game (`getGameView`, `getGameViewForPlayer`, `getGameViewForSpectator`, `getGamePreview`, `getColorOf`) stay plain functions beside it. No behaviour changes.

**Renamed** (the maintainer's request, 27 Dec 2026):

| Before                                             | After                                        | Why                                                                    |
| -------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------- |
| `gamesRoutes`, `meRoutes`, … (9), `router`         | `gamesRouter`, `meRouter`, …, `apiRouter`    | They are Express routers, not routes                                   |
| Controller exports `createGame`, `getGame`, … (27) | `createGameHandler`, `getLiveGameHandler`, … | Never the same name as the service method they call                    |
| `joinGame`                                         | `joinAsPlayer`                               | Spectators join too (#217, part 4)                                     |
| `getCurrentGameOf`                                 | `getCurrentGameSummary`                      | It returns a summary; the private `findCurrentGameOf` returns the game |
| `syncPresence`                                     | `updatePresence`                             | It changes deadlines, not a copy                                       |
| `readGameAccess` / `verifyConnectAllowed`          | `getAccess` / `getSocketRole`                | What they return                                                       |
| `clearGames`                                       | `gameManager.clear`                          | —                                                                      |

**One map:** the manager's only map is `games` (the maintainer's request, 28 Dec 2026). What belonged to one game moved onto the game: the deadline timer (`gameTimers` map → `game.timer`) and the last takeback time (`lastTakebackAt` WeakMap → `game.lastTakebackAt`), so both leave memory with the game. Like `position`, they are never sent to browsers or saved (the views and the saved row list their fields one by one). The admin counters stay, renamed `totalGamesStarted` / `totalGamesFinished` (since the server started; the admin numbers still call them `startedSinceServerStart` / `finishedSinceServerStart`). `removalTimers` (the next-tick `game-removed` event) goes in part 3, when the event is sent right after the save.

**Why a class:** the maintainer chose it (27 Dec 2026). One object holds all live-game state, so there is exactly one place to look, and tests can spy on a method (`jest.spyOn(gameManager, 'resign')`) instead of replacing the whole module.

**Next (#217):** part 2 moves spectators into the `Game` and removes the socket rooms and the spectator-count map; part 3 saves a finished game before it leaves memory; part 4 joins and watches over the WebSocket.

## Step 107 — One map of connections, spectators on the game, takeover; deletion needs WebSocket clearance (GitHub issues #220, #216; #217 part 2 of 4)

**What:** the WebSocket layer keeps one map, `connectionsBySocket` (`websocket/connections.ts`): every open connection, with its game, user and role. A game's connections, a user's connections and the admin's numbers are read from it. Gone: `GameRooms` (`game-rooms.ts`), the spectator-count map (`services/spectator-counts.ts`), `openConnections`, `recentlyEnded`, the three spectator-count pacing variables and the per-request game id map. The spectators themselves are on the game: `game.spectators` (user id → name, each user once), kept by `gameManager.addSpectator` / `removeSpectator`; every view carries its size.

**Decided by the maintainer (28 Dec 2026):**

| Question                                                                                     | Decision                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A user's sockets                                                                             | Found by scanning `connectionsBySocket` (no second map)                                                                                                                                                                                                                                                                                                                             |
| The spectator count                                                                          | Sent at every change, no pacing: every change in a game reaches everyone in it, players and spectators alike, the same messages with `role` as the identifier                                                                                                                                                                                                                       |
| Presence for spectators                                                                      | A new message `{ type: 'presence', white, black }` to everyone; players keep `opponent_presence`                                                                                                                                                                                                                                                                                    |
| A session ending (sign-out, sign-out everywhere, admin end-sessions, ban, sign-in elsewhere) | Never closes an open connection. The session is checked only on connect and reconnect. A banned player keeps playing the open game; if they leave they can't come back and lose by the disconnect rule                                                                                                                                                                              |
| The same user opening the game again (another device or tab)                                 | Takeover: the new connection joins first, the older one closes with the new code `4410 GAME_OPENED_ELSEWHERE` ("Game opened on another device"). The user never counts as away: no countdown, no presence change, no count change. Only the same game: watching other games is untouched. The frontend must treat `4410` as final, or two tabs would keep taking it from each other |
| Deleting an account (#216, done here)                                                        | Needs WebSocket clearance: refused with `409 CONNECTED_TO_GAME` (`details: { gameId, role }`) while the user has any connection open, playing or watching; checked again just before the row is deleted. Nothing is closed for them                                                                                                                                                 |
| The connection id in logs                                                                    | A short random id instead of a counter (`c1`, `c2`… restarted at every deploy)                                                                                                                                                                                                                                                                                                      |
| The heartbeat                                                                                | Kept: it finds dead sockets, and its pings keep quiet sockets open through nginx (which closes one idle for 60 s)                                                                                                                                                                                                                                                                   |

**Why:** one place for each kind of state, and no state that only mirrors another. The session rule lets a player always finish the game they are in; the takeover still keeps one screen per seat.

**Left for later:** the "session ended" event (`services/session-events.ts`: `emitSessionEnded`, the reasons announced to better-auth's delete hook) has no listener any more; removing it touches the sign-in, sign-out and ban code and their tests, so it has its own issue (#224).

**Next (#217):** part 3 saves a finished game before it leaves memory and tells the players (`game_saved`); part 4 joins and watches over the WebSocket.

## Step 108 — A finished game leaves memory after its save; the players are told (GitHub issue #221; #217 part 3 of 4)

**What:** the end of a game, in order (`GameManager.saveThenRemove`):

1. **The result** to everyone in the game, players and spectators (`game_state`, finished).
2. **The save:** one attempt (#7), `saveFinishedGame`, which now resolves to whether the game is in the database.
3. **The save status** to the players: `{ type: 'game_saved', saved }` (the `game-saved` event).
4. **Out of memory:** from then on `404 GAME_NOT_FOUND`, and a new connection gets `4404`.
5. **The close:** its connections get `4000` (the `game-removed` event).

While the game is saved it stays in memory, finished: every action gets `409 GAME_OVER`, and whoever connects or reads it sees the result. It isn't anyone's current game, and isn't counted in the admin's live numbers, so its players may start another game at once.

**Gone:** `removalTimers` (the next-tick `game-removed` timer, #177). The order now comes from the save itself, which always resolves after the caller has announced the result in the same tick.

| Question                        | Decision                                                      |
| ------------------------------- | ------------------------------------------------------------- |
| Who gets `game_saved`           | The players: spectators have no past game to look in          |
| A save that fails               | `saved: false`, then the close as usual; no retry (#7 closed) |
| `clear()` during a save (tests) | No save status and no `game-removed` follow                   |

**Tests:**

- The five endings: result, save status, out of memory, then `game-removed`, in this order. `GAME_OVER` while saving.
- A failing save.
- WebSocket, with the save held open: a new connection gets the result; actions get `GAME_OVER`; then `game_saved` and `4000`.
- A failing save over WebSocket: `saved: false`.
- Spectators get no save status.

## Step 109 — Join and watch over the WebSocket; no POST /games/:id/join (GitHub issue #222; #217 part 4 of 4)

**What:** opening a game's link seats nobody. Someone who isn't one of its players connects as a **visitor** (`role: 'visitor'` on the connection) and gets an offer:

- `seat_available { canWatch }` for a waiting game;
- `seat_taken` for a public game being played.

They answer:

- `join`: `gameManager.joinAsPlayer`; the game starts and the connection becomes a player's;
- `watch`: `requireWatchable`; the connection becomes a spectator's.

`POST /games/:id/join` is removed: `404`. `GET /games/:id` stays: the page reads the preview from it.

**Decided by the maintainer (28 Dec 2026):**

| Question                               | Decision                                                                                  |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| A waiting public game                  | The offer includes watching (`canWatch: true`): the page keeps both buttons, as before    |
| Two people join a private game at once | The second gets `error` `GAME_FULL` ("Someone just took the seat"), then the close `4403` |
| The lobby's Join form                  | It only opens the game page; the page asks again (the Join popup)                         |

**Details:**

- While deciding, a visitor gets nothing of the game and isn't counted: broadcasts go to `audienceOf(gameId)` (players and spectators).
- When someone else takes the seat:
  - a public game's visitors get `seat_taken`;
  - a private game's are closed as above.
- Someone already watching who opens the game again takes over as a spectator, with no offer (#220: no count change).
- A visitor who starts a game of their own is closed with `4431`, like a spectator.
- A cancelled game closes its visitors with `4000`.

**Tests:**

- WebSocket:
  - the offer;
  - nothing before the answer;
  - `join` starts the game;
  - an action before joining is refused;
  - the private and public seat races;
  - `4431` after creating a game;
  - `4000` on cancel;
  - watching after `seat_taken`;
  - the spectator limit at `watch`;
  - `GAME_PRIVATE` for `watch` on a private game.
- HTTP: `POST /games/:id/join` is `404`.
- Unit: `getSocketAccess`, `requireWatchable`.
- Tests that only need a started game seat the second player with `gameManager.joinAsPlayer` (`tests/support/join.ts`).
- **Fault check:** without the changed offer after a taken seat, the two race tests fail.

## Step 110 — No running-saves set and no deletion hand-off; a deleted account's games against people kept as they are (GitHub issue #232)

- **Saves:** `savesInProgress` (game-records) is gone. A finished game already stays in the games map until its one save attempt ends (#221), so `Game.savedToDb` (false until saved) is enough: `waitForGameSaves()` (game-manager; shutdown and tests) waits until no finished game in the map is unsaved, waking on `game-removed` and every 100 ms (`clear()` in tests removes games without the event). A failed save is as before: tried once, the players told, out of memory.
- **Deleting an account:** refused while **any** game in memory has the player, a finished one still being saved too (`findGameInMemoryOf`; `409 GAME_IN_PROGRESS` with `status: 'finished'` for that moment). Deletion no longer waits for saves.
- **The games:** before better-auth deletes the user, `deleteBotGamesOf` deletes its games against the computer. Its games against people are **kept as they are**: no "Deleted player" rename; the database clears the user id with the row (`on delete set null`) and the side keeps its username. `pendingDetaches`, `prepareGamesDetach` / `detachPreparedGames` and the repository's `findGamesToDetach` / `detachGames` are gone. A save that finds an account gone keeps the name too.
- **Trade-off, accepted:** the cleanup runs before better-auth's own transaction. If that transaction fails, the account stays without its computer games; a retry completes the deletion. The old games show the username with no profile link, and a new account may take the same username later.

## Step 111 — The bot's per-game state on the game; the 24-hour bot numbers from the database (GitHub issue #234)

**Why:** the bot code kept its own maps keyed by game id beside the games map, plus counters
that ended at a restart. Like spectators (#220), what belongs to one game now lives on that game,
and what the database already has is read from it. The bot keeps nothing at module level: its
state is `game.bot` in the games map and the shared `engine` (plus `enabledOverride`, tests only).

**On `game.bot`** (`BotSettings`, memory only, never in a view or the saved row):

- `moveSearch` (`EngineSearch`: the move token and an abort controller; no start time, so
  `bot ran out of time` says only `searchRunning`, not for how long): was `pending` in
  `bot-player.service.ts`.
- `failedMoveToken`: was `failedAt`.
- `hintSearch`: was `pendingHints` in `bot-hints.service.ts`.

They go with the game, so there's no clean-up on `game-removed`. `gameManager.clear()` aborts
both searches. `gameManager.listBotGames()` serves `getPendingBotSearches`, `getPendingHints` and
the shutdown clean-up.

**Removed:**

- `activeGames`: a game's end is handled on its one `finished` update (#221).
- `failureListeners` / `onBotEngineFailure`: only tests listened. They read the failure logs now.
- `lastSearch`: it only fed `lastQueueWaitMs` / `lastSearchMs` in `bot ran out of time`. Each
  move's timings are already in `bot move searched`.
- The hint counters (`getHintCounts`, `resetHintCounts`): nothing showed them. The hint logs are
  the record.
- In `bot-monitoring.ts`: `started`, `aborted`, `counted` and `startBotMonitoring`.
- `recentMoveTimings` / `recordBotMove` / `clearBotMonitoring` and `/admin/live` `bots.last5m`
  (the last 5 minutes' move count and queue-wait and search averages and p95): no page showed it,
  and each move's timings are in the saved `bot move searched` log; long waits stay a warning
  (`bot move waited long for an engine`).

**`/admin/live` `bots.last24h`** is now read when asked:

- `getBotGames(since 24 h)` from the saved games (aborted bot games are saved);
- plus the unfinished bot games in memory.

It survives a restart. `abortedByCause` is gone: the cause isn't saved, and the logs say it.
Games in memory count only while `savedToDb` (#232) is false, so a finished game still being saved
is counted once. A save that completes during the request itself could still be counted twice or
missed; that is a monitoring number, so it's accepted.
**Tests:**

- `game.bot.moveSearch` while a search runs, gone once played;
- `failedMoveToken` kept until the move is played;
- `clear()` aborts the search;
- the view never carries the engine state;
- `hintSearch` set while a hint is searched, gone when the game ends;
- the 24-hour numbers from the saved games, surviving a restart (`gameManager.clear()` plus
  `clearBotMonitoring()`), and the 24-hour window;
- the admin route without `abortedByCause`.

## Step 113 — Messages before 'authenticated' are ignored (GitHub issue #240)

**Why:** since #163 the server held up to 10 messages that arrived while the session was being
checked and ran them after `authenticated`, because the page sent a move right after a reload
(an 11th got `NOT_AUTHENTICATED`). The frontend now sends nothing before `authenticated`: it shows
"Connecting to the game…" instead of the board until then, and its socket client refuses to send
(Quick-Chess/QuickChess_Frontend#1 / #141). Decided with the maintainer: no message should arrive
before `authenticated`, and one that still does is ignored.

**What changed:**

- `handleMessage`: a connection without a player yet ignores the message, with no answer and no
  log line (a client could flood it). It still counts against the rate limit, which runs first.
- Gone: `MAX_HELD_MESSAGES`, `Connection.heldMessages` / `HeldMessage`, the replay after
  `authenticated`, and the `NOT_AUTHENTICATED` error code.
- `authenticated` stays the first message on every accepted connection; a refused one is only
  closed.

**Order:** merge after the frontend fix. A page without it may send a move in that moment, which
is now lost.

**Tests:** `tests/integration/websocket/ws-edge.test.ts` "before authenticated": a move sent
meanwhile is never made and the connection gets `authenticated`, `game_state` (no move),
`presence`, `opponent_presence` and no error; 11 early messages: none runs, no error; after
`authenticated` a move runs as usual; a failed or refused check runs nothing. Fault-checked:
answering an early message with an error fails 4 tests.

## Step 114 — Starting a game reads the session from the database (GitHub issue #215)

**Why:** better-auth keeps a session in a signed cookie for 5 minutes (`SESSION.cookieCache`),
so most requests don't read the database. Deleting an account clears that browser's cookies, but
a copy of them elsewhere could still start a game for up to 5 minutes after the account was
gone. That game couldn't be played (the WebSocket reads the database) and wasn't saved against
the computer, but it sat in memory for an account that no longer existed. #233 already closed
the other gap #215 named (a game started while the deletion runs: checked again last).

**What changed:**

- `requireCurrentPlayer` (`middlewares/require-player.ts`): `requirePlayer` with
  `readPlayerSession(…, { uncached: true })`, as `requireAdmin` does. The games router uses it
  for every POST (`POST /games`, `POST /games/bot`); its other routes keep the cookie cache. A
  deleted account, or a session that has ended, gets `401 MISSING_TOKEN` at once.
- Taking a seat is the WebSocket `join` message, and the socket reads the database already, so
  nothing else that puts a player in a game uses the cache.

**Cost:** one session read per game started. Games are started rarely next to the other
requests, so the cookie cache still saves most reads.

**Considered:** a short-lived in-memory set of deleted user ids. Rejected: one more in-memory
variable, lost at a restart, and it wouldn't cover a session ended by signing out or a ban.

**Tests:** `tests/integration/http/delete-account.test.ts`: a copied cookie with the cache
cookie still reads `GET /me` after the deletion but gets `401 MISSING_TOKEN` from `POST /games`
and `POST /games/bot`, with nothing in memory; a live account with the cache cookie still starts
a game. Fault-checked: with `requirePlayer` on the POST routes the first test fails (201).

## Step 115 — Play: one button, matched with whoever is looking (GitHub issue #242)

**Why:** the lobby redesign (decided with the maintainer, 28 Dec 2026): besides private games
shared by link, a **Play** button that pairs two people who want a game now.

**Decided:**

- `POST /games/play`: a search waiting → its empty seat, the game starts; none → a new search.
  First come, first served (the games map keeps creation order); colour random; 10+0. Rating-based
  pairing stays for later (#66).
- Play games are always public (watchable live and replayed); `matchmaking: true` for life. The
  storage stays `visibility` so installed apps are unchanged.
- The search lasts `PLAY_SEARCH_TIMEOUT_MS` (default 5 min), then is removed with the new close
  code `4001` "No opponent found" (game-removed now carries a reason). `4000` stays for every
  other removal.
- Once its page has connected, any disconnect ends the search at once: nobody is matched with a
  player who isn't there. Before the first connection the usual minute applies (the page connects
  right after the POST).
- A search is invisible by id to everyone but its player (404 / 4404): it can't be joined or
  watched by link. Once matched it is a public game like any other.
- A new search needs a `MAX_LIVE_GAMES` slot; being matched needs none. 20 Plays a minute per player.
- In memory, like every live game: correct with one server instance (as today).

**Tests:** `tests/unit/services/play.test.ts` (pairing, order, the one-game rule, the limit, expiry,
leaving, hidden search, a bot game or a search blocks the rest, the live numbers, account deletion sees the search) and `tests/integration/websocket/ws-play.test.ts` (HTTP answers, 409, 401,
429, the matched state on the searcher's page, `4001`, removal on close, a second tab takes over and the search goes on, a reload ends it, `4404` / `404` to others,
watching once matched). Fault-checked: switching off the leave rule, the hiding, the expiry reason or
the search timer each fails a test.

## Step 116 — The Spectate list; spectators never take the seat (GitHub issue #243)

**Why:** the lobby redesign (decided with the maintainer, 28 Dec 2026): a **Spectate** button that
lists every live game that can be watched, and watching as its own path.

**Decided:**

- `GET /games/spectate?waiting=`: public games being played (people and the computer), most watched
  first, then the most recently started; then public games by link waiting for their second
  player, newest first; at most 100, waiting ones dropped first. `waiting=false` hides the waiting
  ones (the app's switch, on by default).
- Never listed: private games, Play searches (their player's until matched, #242), finished games
  being saved, the viewer's own game. Deadlines are checked on the way (a game whose clock ran out
  ends; a waiting game whose creator is away is removed).
- Tiles carry names, the bot, the time control, the move count and the watcher count; no moves or
  clocks, no ids of accounts.
- **A spectator never takes the seat:** `join` from a spectator → `error NOT_A_PLAYER`, they keep
  watching. Before, a spectator of a waiting public game could take the seat on the same
  connection (#222); the frontend's Join as player button on the spectator view goes away
  (Quick-Chess/QuickChess_Frontend#203). An installed Android app showing it gets the error.
- 30 list requests a minute per player (the app refreshes every 10 s).

**Tests:** `tests/unit/services/spectate-list.test.ts` (contents, bot tiles, waiting tiles, the
switch, never-listed cases, deadlines, order, the 100 limit),
`tests/integration/http/spectate-list.test.ts` (401, the shape with no ids, the switch, empty, 400,
the route before `/:id`, 429), `ws-spectators.test.ts` (a spectator's `join` → `NOT_A_PLAYER`, the
seat stays empty; someone joining by link starts the game for the spectator). Fault-checked: listing
private games, your own, searches, ignoring the switch, the order, or letting a spectator join each
fails a test.

## Step 118 — Play picks a random search when several are waiting (GitHub issue #249)

**Why:** the maintainer's choice (28 Dec 2026): no search is favoured for when it arrived.

**Decided:**

- `gameManager.play` collects the live searches (expired or abandoned ones are removed first, so
  they are never picked) and takes one at random (`playRandom.index`, `crypto.randomInt`). One
  left: that one, with no pick.
- **Only Play searches** are in the pick. A Private game waiting for its friend is never matched by
  Play, Spectators On or Off.
- Normally only one search waits (each Play matches it), so players see no change today. The rule
  carries over to rating pools later (#66).

**Tests:** `play.test.ts` gets 5 new tests: the pick decides which; not by age; expired not counted;
a private game is never in the pick; the real random reaches each of 3 searches. Going back to
oldest-first fails 3 of them.

## Step 119 — Spectators On/Off wording and the link rules (GitHub issue #247)

**Why:** the lobby redesign's third feature (decided with the maintainer, 28 Dec 2026): the app
says **Spectators On/Off** instead of public/private, and a waiting game opened by link or code
asks only "Join this game?".

**Decided:**

- **No change on the server.** `visibility` stays `public` / `private` in the API and the
  database (installed Android apps keep working); leaving it out still means `private`; the app's
  forms send On by default.
- **The link rule is the app's.** The server can't tell a link visitor from someone who chose
  **Spectate** in the list, and the list must be able to watch a waiting public game. So every
  visitor of a waiting public game gets `seat_available` with `canWatch: true`; the app shows a
  link visitor only the seat and sends `join`, and the list's button sends `watch`.
- **A game being played opened by link:** On → watching; Off → `4403`, as before.

**Tests:** `ws-spectators.test.ts`: two visitors get the same offer; `join` seats one as a player,
`watch` makes the other a spectator who then sees the game start. **Docs:** api.md and
websocket.md give the On/Off wording and who sends what.

## Step 120 — A bot search checks the game's moves in one replay (GitHub issue #252)

**Why:** found while preparing the bot calibration (#148). `buildSearchCommands` checked each
move with `isLegalUciMove(fen, moves.slice(0, index), move)`, which replays the game from the
start for every move: quadratic in the game's length. Measured on a developer machine: 66 ms at
20 plies, 338 ms at 60, 818 ms at 100 and 1.36 s at 120, for every bot move. The work is
synchronous, so it blocked the server's event loop (every human game waited) and counted on the
bot's clock (in a 10+0.1 test match the bot lost every game on time, even at depth 1).

**Decided:**

- **`firstIllegalUciMove(fen, moves)`** in `chess-rules.ts` plays the moves once and returns the
  index of the first illegal one (or -1). `buildSearchCommands` uses it, with the same error
  ("Move N is not a legal UCI move") and still sends nothing when a move is refused.
- **Just as strict.** A malformed move, a needless promotion suffix (`e2e4q`, which chess.js
  would quietly ignore) or a missing one is refused: the move chess.js played, in UCI (`lan`),
  must equal the one asked for.
- The other checks (the engine's answer, the styles' move features) already replay the game only
  once per bot move, so they stay as they are.

**Tests:** `chess-rules.test.ts`: all legal, the first illegal move at the start, middle and end,
malformed moves, promotion suffixes, agreement with `isLegalUciMove`, an invalid FEN, and 400
plies checked in under 300 ms. `uci.test.ts`: the error names the right move, a needless suffix and
a move after mate are refused, and a 300-ply game is built quickly with every move sent. With the
old check, the 300-ply test fails.

## Step 121 — The bot calibration workflow (GitHub issue #254, part of #148)

**Why:** the bot levels' ≈Elo values are estimates. #148 measures them against Stockfish anchors with fastchess. This step adds the tooling. The results and the adjusted `BOT_LEVELS` follow in their own pull request, once a run has finished.

**Decided (with the maintainer, 29 Dec 2026):**

- **On GitHub Actions, by hand** (`bot-calibration.yml`, `workflow_dispatch` only): never on the production server, and not on a developer machine for hours. The repository is public, so the runner time is free.
- **500 games per pairing.** Each pairing is split over 2 jobs (`shards`) that run at the same time, so no job nears the 6-hour limit. All inputs can be changed per run: pairings, games, shards, games at once, and time control.
- **The bot plays as on the server, styles included.** `scripts/calibration/character-uci.ts` is a small UCI engine built from the server's own code: `resolveBotStrength`, `searchLimitsFor`, MultiPV, `chooseStyledMove` and `UciEngine`. It imports the modules directly, not `engine/index.ts`, which loads the server's settings.
- **Anchors and chain:**
  - levels 4–7 play Stockfish at `UCI_Elo` 1350 / 1650 / 2000 / 2400;
  - levels 1–3 are chained: 3 against 1320, 2 against 3, 1 against 2.
- **Time control:** 60+0.6, where Stockfish's `UCI_Elo` is calibrated.
- **Opening book:** `8moves_v3`, balanced.
- **Downloads pinned by SHA-256:**
  - fastchess v1.8.3-alpha (Linux x86-64);
  - the book, at commit `37751b0` of `official-stockfish/books`;
  - Stockfish, as on the server (`install-stockfish.sh`).
- **The report counts losses on time.** A smoke run showed what happens when the bot's per-move overhead outgrows its clock. The quadratic move check (#252) caused that; with it fixed, losses on time should stay near 0, and the column makes it visible if they don't.

**Tests:** `tests/unit/scripts/calibration.test.ts` (58 tests):

- the adapter on the fake engine:
  - the handshake;
  - each level's settings;
  - the depth limit for levels 1–3;
  - MultiPV for styled characters;
  - the same move as `chooseStyledMove` with the same seed;
  - the tolerance respected;
  - deterministic;
  - the clock budget from `wtime`/`btime`;
  - `position fen`;
  - a new game id per `ucinewgame`;
  - the score in the info line;
  - an engine failure;
- the Elo maths:
  - parsing pairings;
  - counting results and losses on time from PGN;
  - the Elo difference and its margin;
  - chains in any order;
  - averaging several pairings;
  - unreachable chains and loops;
  - the report.

**Checked by hand:** short local fastchess matches with the real Stockfish 19: level 4 against the 1350 anchor, and level 1 against level 2.

## Step 122 — Bot levels retuned from the first calibration run (GitHub issue #148)

**Why:** the first calibration run (29 Dec 2026, run 52493421430, 500 games per pairing; results in `docs/bot-strength.md`) showed:

- levels 4–7 play at their `UCI_Elo`;
- levels 1–3 measured about 1080 / 1370 / 1690 instead of 400 / 700 / 1000;
- level 3 was stronger than levels 4 and 5.

**Decided (with the maintainer, 29 Dec 2026):** a ladder **about 300 Elo apart: 600, 900, 1200, 1500, 1800, 2100, 2400**, then level 8 at full strength.

- **Levels 4–7:** `UCI_Elo` at the target, except level 5. It is set at 1840, because Vera's aggressive style measured about 40 below its setting.
- **Levels 1–3 play at `UCI_Elo` 1320 (Stockfish's lowest) with deliberate mistakes.** Each move is, by chance, a random legal move instead of the engine's: 25% / 12% / 4% to start. The next runs tune these numbers. Run 2 (52519980081) measured 735 / 970 / 1159 for levels 1–3 and 1454 / 1769 / 2094 for 4–6; levels 1–3 were retuned to 35% / 15% / 2.5% (decided with the maintainer). Run 3 (52548819771) measured 613 / 951 / 1212 for levels 1–3: with level 7 from run 1 (2397), every level is within 75 of its target, so the ≈Elo shown stays 600, 900, … 2400 (no change to `approxElo`). Closes #148.
  - `Skill Level` 0 with depth 1 already measured about 1080, so the engine's own settings can't reach 600.
  - A single number per level is easy to tune and keeps the three in order.
  - Random moves are how beginners lose: pieces left hanging, threats missed.
- **One move choice for the server and the calibration:** `chooseBotMove` in `src/engine/style.ts`. It plays a mistake if the chance says so, else the style's pick (`chooseStyledMove`), else the engine's move. The calibration adapter calls the same function, so what is measured is what is played.
- **Seeded** like the style (game and position), so a position in a game always gives the same move.
- **A scripted engine is never swapped for a mistake** (`Engine.scripted`, true for `FakeEngine` unless its script says otherwise). The unit, integration and end-to-end tests play fixed lines with the fake (`BOT_FAKE_LINE`), and these stay exact.
- **A mistake reports no score to fastchess** (no `info` line). It isn't one of the engine's lines, so its score is unknown, and the best line's score would mislead the adjudication.
- **The calibration workflow's default pairings** follow the new anchors: `L7-A2400, L6-A2100, L5-A1800, L4-A1500, L3-A1320, L2-L3, L1-L2`.

**Tests:**

- `style.test.ts`:
  - `deliberateMistake`: never with no chance, always with 1, about as often as the chance, spread over the legal moves, deterministic, legal moves read only when needed;
  - `chooseBotMove`: mistake, then style, then engine;
  - `isStyled`.
- `strength.test.ts`: the ladder; levels 1–3 at 1320 with fewer mistakes at each level up; none from level 4.
- `bot-player.service.test.ts`: mistakes with a real engine; none at level 4; none with a scripted engine.
- `calibration.test.ts`:
  - the adapter plays exactly `chooseBotMove`'s move;
  - mistakes at levels 1–3, level 1 the most, none at level 4;
  - a mistake reports no score.
- The changed level values in the existing tests.

## Step 123 — k6 load tests (GitHub issue #257, part of #256)

**Context:** nobody knows how many players one server holds or what breaks first; the caps are
guesses. The only load script (`scripts/load/bot-load.ts`, #63) broke when taking a seat moved
to the WebSocket (#222).

**Decision:**

- **k6**, scripts in TypeScript under `load-tests/` (k6 runs them as they are). Seven
  scenarios (A–G: human games, bot games, spectators, matchmaking, sign-in burst, reconnect
  storm, soak) and five profiles (smoke, load, stress, spike, soak) from one setting.
- **Real moves:** random legal moves from chess.js, imported by k6 from `node_modules`, instead
  of pre-made move lists: bot games need the position anyway.
- **Accounts:** two per virtual user (`loadtest-001` …), one shared password from the
  environment, created by the maintainer with `scripts/load/create-accounts.ts`. Each VU signs
  in its accounts once (a sign-in ends the other sessions) and clears a game they left behind.
- **Safety:** thresholds stop the run when they fail (`abortOnFail`), private games except
  scenario C, a manual-only workflow with one run at a time, and the maintainer's OK before every
  run. A cap reached counts as `refused`, not a failure.
- **Tests:** only the pure parts (`load-tests/lib/`) are type-checked and unit-tested; the k6
  files use k6's modules, which have no types in this project (no new dependency). Each scenario
  passed a smoke run against a local server.
- `scripts/load/bot-load.ts` removed; [bot-capacity.md](docs/bot-capacity.md) now uses
  scenarios A and G.

## Step 124 — A live dashboard for load tests run locally (GitHub issue #264, part of #256)

**Context:** k6's own dashboard graphs only its built-in metrics (the scenarios' metrics only in
tables) and knows nothing of the server: a run's breaking point had to be matched by hand with
the server's log.

**Decision:**

- `scripts/load/dashboard.ts` runs k6 with `--out json=-` (and `--quiet`: the progress bar
  shares that output) and reads its measurements line by line; `load-tests/lib/live-stats.ts`
  (pure, unit-tested) groups them in 5-second buckets: percentiles, counts, rates, and
  breakdowns by tag.
- One page (`load-tests/dashboard/index.html`), no libraries, no install: SVG charts, updates
  every 2 s over server-sent events, light and dark, a table view of every chart. Only on
  127.0.0.1.
- The server's side from `/insights/summary` every 10 s, signed in as the last load-test
  account, which the scenarios no longer use (a sign-in would end a player's session).
- Saved as one HTML file with its numbers when k6 ends. Local only: a runner on Actions cannot
  be reached while it runs (#261 keeps k6's page there).

## Step 125 — Email through AWS SES (GitHub issue #134)

**Context:** email verification (#18) and password reset (#20) need the server to send email.
#134 planned Resend. The project already runs on AWS (EC2, Amplify).

**Decision:**

- **AWS SES instead of Resend:** the domain is verified there and sending works; no account with
  another company. The cost: a new SES account sends only to verified addresses until AWS
  approves production access.
- **The SDK (`@aws-sdk/client-sesv2`), not SMTP:** no mail library, and a refusal comes back
  with a named reason.
- **One function**, `sendEmail` (`services/email.service.ts`), for every email. The content comes
  from `lib/email/email-templates.ts`: verify email, reset password, email changed, account
  deleted. Simple HTML built with the text from the same content; the full designs are #139.
- **Settings are optional, without defaults:** `AWS_REGION`, `AWS_ACCESS_KEY_ID`,
  `AWS_SECRET_ACCESS_KEY`, `MAIL_FROM`. With any missing, the server starts, and an email is
  logged, not sent, without an error: contributors have no keys. Rejected: refusing to start, and
  answering `503`.
- **Logs** hold the email's type and the user's id, never the address, the subject or a link: log
  entries are saved in the database. SES's refusals can name the address, so it is taken out of
  the thrown error too (better-auth logs that one itself).
- **No answer within 15 seconds** is `EMAIL_RESULT_UNKNOWN`, not `EMAIL_NOT_SENT`: SES may have
  accepted the email.
- **`POST /admin/test-email`**, admins only: checks the settings on any server. It shows SES's own
  reason (`502 EMAIL_NOT_SENT`), which players must never see. A public route would let anyone
  send email from the domain.

**Not done here:** nothing sends the four emails yet (#18, #20 and #15 do, with the setting for the
website's address if they need it); bounces and complaints are only visible in the SES console.

**Tests:** `email.service.test.ts` (SES faked: what is sent, each setting missing, a refusal, a timeout,
no private data in the logs), `email-templates.test.ts`, the route in `admin.test.ts` and
`test-email.test.ts`. The test setup
blanks the four settings, so tests never use a developer's keys.

## Step 126 — New accounts verify their email with a code (GitHub issue #18)

**Context:** anyone could sign up with an address that isn't theirs, and password reset (#20) needs
addresses that work. Since Step 125 the server can send email.

**Decision:**

- **A 6-digit code, not a link:** it works when the email is opened on another device, and in the
  Android app. better-auth's email OTP plugin makes, stores and checks it.
- **The account is created first, without a session.** Verifying the email signs the player in.
  _Not taken:_ creating the account only after the code: better-auth has no such flow, and the
  password hash would have to be kept somewhere else meanwhile. The cost: a mistyped address
  leaves an unverified account, which keeps its username. Accepted, no cleanup.
- **The server sends the code itself** after sign-up, and after a sign-in with the right password to
  an unverified account. The page sends one only when Resend is pressed, so reloading it sends
  nothing.
- **better-auth's default limits only:** 3 wrong tries per code, 3 Resends a minute per IP address,
  3 codes entered a minute per IP address. Only the last is a setting (`RATE_LIMIT_VERIFY_EMAIL`):
  the end-to-end tests verify every account from one address. _Not taken:_ our own counters per
  account.
- **The code is stored as an HMAC** with the server's secret: a plain hash of 6 digits is found by
  trying all million of them.
- **Resend sends nothing to a verified account:** verifying signs in, so the code would be a way in
  without the password.
- **A used email is still refused at sign-up** (`USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`). With
  verification required, better-auth would answer as if it had worked, and the player would wait for a
  code that never comes. The cost: sign-up tells who has an account, as before.
- **`users.verified_at`** keeps when the email was verified, next to better-auth's
  `email_verified`, in the same write.
- **Always on, no switch.** A server without the email settings logs an error at startup. _Not
  taken:_ requiring it only when those settings are there: one missing key would silently turn it
  off in production.
- **On the test database every code is `123456`**, for the end-to-end tests and contributors, who have
  no inbox. It is a constant next to that database's URL (`src/db/test_db.config.ts`), used only with
  `USE_TEST_DATABASE=true`; on any other database codes are random. _Not taken:_ an env variable the
  server refuses to start with outside the test database (set by mistake in production, it would take
  the site down at the next restart); a fake email server.
- **Accounts from before this** are deleted from production by the maintainer, by hand, just before
  the deploy; their players sign up again. The restart creates the default admin again, verified.
  _Not taken:_ marking them verified, though nobody checked their addresses.

**Not done here:** `scripts/load/create-accounts.ts` can't verify its accounts
([performance.md](docs/performance.md)); sign-in and sign-up limits still count successes too.

**Tests:** `email-verification.test.ts` (the code read from the email, through the whole app), the
limits in `auth-rate-limit.test.ts`, the rows on Postgres in `tests/db/better-auth.test.ts`, the
settings in `env.test.ts`, the email in `email-templates.test.ts`. Tests about other things use
`markEmailVerified`.
