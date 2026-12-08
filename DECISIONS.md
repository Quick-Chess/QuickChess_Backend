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
  Repetition draws need the move history (see step 6).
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
- **Passwords: bcrypt, cost 12** (from demo-framework). Login with an unknown name takes as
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
- **Deleting an account** (not possible yet) keeps its games, unlinked (`ON DELETE SET NULL`);
  deleting a game deletes its moves (`CASCADE`).
- **Existing accounts in `data/users.json` are not copied** (the user's choice: start empty).
- **`drizzle/` is excluded from Prettier** (generated files).

### Step 15, part 2 — the app uses the database

The migration was run by the user (tables created). Then:

- **`src/db/client.ts`**: one `pg` pool (`DB_POOL_MAX`, default 10; idle connections closed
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

---

## Open items (known gaps)

- **Active games are never removed from memory** while being played (they end by themselves
  through the clocks and the absence rules). Finished games leave after the rematch window
  (Step 17); waiting ones after 30 minutes.
- Guests are never removed from memory.
- No limits on how many guests/games one client can create (no rate limiting).
- No limit on repeated draw offers: a player can offer again right after a decline (annoying
  for the opponent, harmless otherwise).
- Clock display ignores network delay (see step 5).
- Login tokens can't be revoked: a stolen token works until it expires (7 days). Fix with
  refresh tokens once the database exists.
- No limit on login attempts (password guessing). demo-framework has a login rate limit to
  bring over.
- **A guest-vs-guest game is gone after its rematch window** (it is never saved): its link then
  says "no live game".
- **Saving runs in the background**: in the few milliseconds between a game ending and its row
  being written, it is in neither list. Not visible in practice.
- Past games are sorted by `ended_at` with no index on it; fine for now. With many games per
  account, add indexes on (`white_user_id`, `ended_at`) and (`black_user_id`, `ended_at`).
- **Neon's `sslmode=require`**: `pg` warns that its next major version will weaken it; use
  `sslmode=verify-full` (same as today's behaviour). `.env.example` shows that.
- A finished game whose save failed (database unreachable at that moment) is only logged, not
  retried.
- **The SQL is not tested** (tests run without a database; Step 19 covers the rules through
  the in-memory stand-in). Needs a separate test database (a Neon branch or Postgres in
  Docker) and a decision on how to run it.
