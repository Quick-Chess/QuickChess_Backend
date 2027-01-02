# HTTP API

[← Back to the README](../README.md)

The REST endpoints, how sessions work, and the shape of a game. Live play uses the [WebSocket protocol](websocket.md); errors are described in [Errors and logs](errors-and-logs.md).

| Method + URL                                         | Session cookie      | Success                                                                                                                  |
| ---------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /health`                                        | —                   | `200 { status: "ok", uptimeSeconds }`                                                                                    |
| `GET /health/ready`                                  | —                   | `200 { status: "ready", engine, engineVersion }`, `503` no DB                                                            |
| `GET /app/version`                                   | —                   | `200 { android: { minVersion, latestUrl } }`                                                                             |
| `POST /api/auth/sign-up/email`                       | —                   | `200 { user }` ([better-auth](#better-auth-apiauth))                                                                     |
| `POST /api/auth/email-otp/verify-email`              | — (sets it)         | `200 { status: true, user }` ([verifying the email](#verifying-the-email))                                               |
| `POST /api/auth/email-otp/send-verification-otp`     | —                   | `200 { success: true }`                                                                                                  |
| `POST /api/auth/sign-in/username`, `/sign-in/email`  | — (sets it)         | `200 { redirect: false, user }`                                                                                          |
| `POST /api/auth/sign-out`                            | — (removes it)      | `200 { success: true }`                                                                                                  |
| `POST /api/auth/delete-user`                         | a user (removes it) | `200 { success: true, message: "User deleted" }` ([below](#deleting-an-account)); `403`, `409`                           |
| `GET /me`                                            | a user              | `200 { user }`                                                                                                           |
| `POST /games`                                        | a user              | `201 { ...game, role, yourColor }`                                                                                       |
| `POST /games/play`                                   | a user              | `201 { ...game, role, yourColor }`: matched (active) or a search (waiting) (below, **Play**); `409`, `429`, `503`        |
| `GET /bots`                                          | —                   | `200` the bot catalogue ([below](#games-against-the-computer))                                                           |
| `POST /games/bot`                                    | a user              | `201 { ...game, role, yourColor }`, already active                                                                       |
| `GET /me/game`                                       | a user              | `200 summary` or `200 null` (one game at most, #175)                                                                     |
| `GET /me/stats?opponent=`                            | a user              | `200 { played, wins, losses, draws }`                                                                                    |
| `GET /me/past-games`                                 | a user              | `200 { games, page, pageSize, total, totalPages }`                                                                       |
| `GET /me/past-games/:id`                             | a user              | `200 saved game with its moves`                                                                                          |
| `GET /public-games/:id`                              | a user              | `200` a public game's replay, or any game you played (`youPlayed`) ([below](#public-replays-and-player-profiles)); `404` |
| `GET /players/:username`                             | a user              | `200 { username, joinedAt, stats: { human, bot } }`; `404 PLAYER_NOT_FOUND`                                              |
| `GET /players/:username/public-games?cursor=&limit=` | a user              | `200 { games, nextCursor }`, newest first; `404 PLAYER_NOT_FOUND`                                                        |
| `GET /games/spectate?waiting=`                       | a user              | `200 { games }`: live games you may watch ([below](#the-spectate-list)); `400`, `429`                                    |
| `GET /games/:id`                                     | a user              | `200` by role ([below](#public-and-private-games)); `403`, `404`                                                         |
| `DELETE /games/:id`                                  | the game's creator  | `204` — cancel before anyone joined                                                                                      |

- **Public routes** are only those with `—` above, plus `/api/auth/*`. Every other route answers
  `401` without a session (GitHub issue #188): `requirePlayer` guards the whole `/games`, `/me`,
  `/insights`, `/players` and `/public-games` routers, `requireAdmin` the whole `/admin` router, and a test sends every
  registered route a request without a session, so a route added without a guard fails CI.
- **`/games/:id`** answers by who is asking (GitHub issues #188, #201): see
  [Public and private games](#public-and-private-games). Cancelling (`DELETE`) is for the
  creator only (anyone else: `404`). Joining is open to anyone signed in with the link while the
  game waits and who has no other game; a game already being played answers `409 GAME_FULL`.
- **One game per player** (GitHub issue #175): a game waiting for an opponent, or one being
  played, against a person or the computer. Creating (`POST /games`, `POST /games/bot`) or
  joining while you have one answers `409 GAME_IN_PROGRESS` with
  `details: { gameId, status: 'waiting' | 'active' }`: your game, so the app can lead you to it.
  Your game is never cancelled for you: cancel or finish it first. Opening your own game's link
  again (joining a game you are in) still works. The rules are two pure functions in
  `services/game-eligibility.ts`. **Creating** (a game or a bot game): another game →
  `GAME_IN_PROGRESS`; then a full server → `503 TOO_MANY_LIVE_GAMES` (bot games then
  `503 BOT_BUSY` at `MAX_BOT_GAMES`). **Joining**, in this order: already in this game → the game
  unchanged; another game → `GAME_IN_PROGRESS`; both seats taken → `GAME_FULL`; otherwise the empty
  seat.
- **`/me`** says who the session cookie belongs to: `user` is
  `{ username, email, createdAt }`. The browser calls it on page load; `401` means no cookie,
  or one that is no good.
- **`/me/game`** is your game in server memory that is waiting for an opponent or in progress
  (one at most, #175), or `null`. Its fields: `gameId`, `status`, `yourColor`, `opponent`
  (`null` while nobody has joined), `movesPlayed`, `bot`, `takebacks`, `createdAt`. Finished games
  are in `/me/past-games`.
- **`/me/past-games?result=all|win|loss|draw&opponent=all|human|bot&page=1`** lists the account's
  saved games, 20 per page, newest first (by end time). Every parameter is optional (`all`, `all`,
  1). `opponent=human` is games against people, `bot` against the computer (#62). Aborted and
  assisted games are listed; `result=draw` leaves aborted games out. A page past the end has no
  games. Bad values → `400 VALIDATION_ERROR`.
- **`/me/past-games/:id`** returns one saved game for the replay: players, result, clocks, final
  position and the moves. Only the
  game's players can see it; anyone else gets `404 GAME_NOT_FOUND`.
- **`/me/stats?opponent=human|bot`** counts the account's saved games against people (the
  default, so the record keeps meaning "against people") or against the computer (#62), never
  both together. **Aborted games** (no result) and **assisted games** (takebacks or hints) are
  not counted. Another value → `400 VALIDATION_ERROR`.
- **Past games carry** `outcome` (`win`, `loss`, `draw`, or `aborted` for a bot game with no
  result), `bot`, `takebacks`, `assisted` (takebacks or hints were used: show a badge) and
  `hintsUsed` (#142). `/me/past-games/:id` also has `hintPlies`: the plies (moves played before
  it) at which each hint was shown, for the replay.
- **Both carry `visibility`** (`public` or `private`, #210): as the game was created (#201), saved
  since #202; older games are `private`. For the app's badge; nothing changes it. The app words
  it **Spectators On** (`public`: watchable live and a public replay) or **Off** (#247).
- **A finished game leaves memory the moment it ends** (GitHub issue #177): the players get its
  last `game_state` (the result), then their connections close with `4000`. From then on the
  game id gives `404 GAME_NOT_FOUND` on `/games/:id` and on join; the game is read only from
  the database, at `/me/past-games/:id`. There is no rematch (a past game saved before #177 may
  still have `rematchOf`).

**better-auth: `/api/auth/*` (GitHub issue #130, epic #138)**

Every session is a better-auth session since GitHub issue #131. Its routes are better-auth's own
([docs](https://better-auth.com/docs)): `POST /api/auth/sign-up/email`
`{ username, email, password }` (reserved usernames refused; a bad field → `400 VALIDATION_ERROR`
with `details: [{ path, message }]`, one per problem), `POST /api/auth/sign-in/username`
`{ username, password }`, `POST /api/auth/sign-in/email` `{ email, password }`,
`GET /api/auth/get-session`, `POST /api/auth/sign-out`. Passwords are bcrypt. Sign-up and
sign-in answer `{ user }` (sign-in also `redirect: false`); sign-in sets the cookie, sign-up only creates the account ([verifying the email](#verifying-the-email)); better-auth's
`token` field and `user.id` are removed from these bodies (an after-hook in `auth/auth.ts`), so
page JavaScript never sees the session token or an id there. `GET /api/auth/get-session` answers `{ session, user }`
without the session token, the session id and the user id (`session.token`, `session.id`,
`session.userId`, `user.id`), or `null` with no session. Only the website's origin (`CORS_ORIGINS`) may use its cookie
sessions; the Android app's page runs there too. Bodies are JSON (sign-up and email
sign-in also take form bodies), at most 100 kB (`413 PAYLOAD_TOO_LARGE`). Every route that takes a
password refuses one over 72 bytes. `POST /api/auth/update-user` is switched off (404): players
can't rename themselves. `GET /api/auth/list-sessions` and `POST /api/auth/change-password` are
switched off too (404): they answer with session tokens in the body, and nothing uses them yet.
`GET /api/auth/delete-user/callback` (the link of a deletion confirmed by email) is switched off:
deletion is confirmed in the app. Its errors have their own shape: see
[Errors and logs](errors-and-logs.md).

<a id="verifying-the-email"></a>

**Verifying the email (GitHub issue #18)**

A new account has no session until its email is verified.

1. **Sign-up** creates the account (`emailVerified: false`) and the server emails a 6-digit code that
   works for 10 minutes. If the email can't be sent, sign-up still answers `200`: use Resend.
2. **`POST /api/auth/email-otp/verify-email`** `{ email, otp }`: the right code verifies the email and
   signs the player in (`{ status: true, user }` and the cookies). Otherwise:
   - `400 INVALID_OTP`: a wrong code, one already used, or none was sent;
   - `400 OTP_EXPIRED`: older than 10 minutes;
   - `403 TOO_MANY_ATTEMPTS`: after 3 wrong tries the code is used up, and a new one is needed.
3. **`POST /api/auth/email-otp/send-verification-otp`** `{ email, type: "email-verification" }`
   (Resend): a new code; the one before stops working. An unknown or already verified email gets
   the same answer and no code. Any other `type` → `400 VALIDATION_ERROR`.

**Signing in before that** with the right password sends a new code and answers
`403 EMAIL_NOT_VERIFIED` with `details: { email }`: a player who signed in by username hasn't given
the email, and the verify page needs it. A wrong password gets the usual `401`.

`GET /me` answers `{ user: { username, email, emailVerified, createdAt } }`. The plugin's other
routes (signing in, resetting the password or changing the email with a code) and verifying by link
are switched off (`404`).

**Deleting an account (GitHub issue #17)**

`POST /api/auth/delete-user` with an empty JSON body `{}`, signed in. No password: a session of
any age may delete (`freshAge: 0` in `auth.ts`; the app asks for a confirmation instead). Deletion
is immediate, with no grace period and no email.

- **Refused** (better-auth's error shape, `{ code, message, details? }`):
  - `403 ADMIN_CANNOT_BE_DELETED`: an admin account (the default admin would be created again
    from `.env` at the next start);
  - `409 GAME_IN_PROGRESS` with `details: { gameId, status }`: the player has a game in memory:
    waiting, being played (against a person or the computer), or finished and still being saved
    (`status: 'finished'`, for a moment; GitHub issue #232). Nothing is ended for them: finish
    or cancel it first;
  - `409 CONNECTED_TO_GAME` with `details: { gameId, role }` (GitHub issue #216): the user has a
    game page open, playing or watching (any open WebSocket connection). Leave the game page
    first. Checked again just before the account is deleted, so a page opened meanwhile refuses
    it too.
- **What happens**, in order (`beforeDelete` and `afterDelete` in `auth.ts`,
  `services/account-deletion.service.ts`):
  1. its saved **games against the computer are deleted** (their moves with them; GitHub issue
     #232);
  2. better-auth deletes the user's sessions, login account and user row in one transaction; the
     database clears its user id in its **games against people, which are kept as they are**
     (`on delete set null`): its side keeps its username as the name, and the opponents keep the
     games with their record. Public ones stay public (to be discussed: GitHub issue #212). No
     WebSocket is open (refused above), so nothing is closed. The answer clears the cookies.

  If step 1 fails, nothing has changed: the answer is an error. If step 2 fails, the answer is an
  error and the account stays without its games against the computer; the next attempt deletes
  it.

- **Afterwards:** its profile answers `404 PLAYER_NOT_FOUND`; its username and email can be used
  by a new sign-up; a game saved later with its id (a game created in the 5 minutes the cookie
  copy still passes HTTP checks) is saved without the id, its name kept, or not at all for a game
  against the computer. Its old games show its username with no profile link; a new account
  may later take the same username (GitHub issue #232). Logs are kept and expire with the log retention (GitHub issue #47).

**Limits per IP address** (#5, better-auth's limiter; the address is nginx's `X-Real-IP`):
`RATE_LIMIT_SIGN_IN` (10) attempts on each sign-in route, `RATE_LIMIT_SIGN_UP` (5) sign-ups,
`RATE_LIMIT_VERIFY_EMAIL` (3) codes entered and 3 Resends (#18; window 1 minute),
100 requests on any other `/api/auth` route. A count starts again only after a whole window
with no request: 15 minutes for sign-in, an hour for sign-up, 10 seconds for the rest (the
window runs from the last allowed request, not the first). One more before that answers `429` with better-auth's body `{ "message": "Too many requests. Please try again later." }`
(no `code`) and the header `X-Retry-After` (seconds), until the time is up. CORS exposes
`Retry-After` and `X-Retry-After`, so the website can read them. The counts are in
the server's memory: a restart forgets them.

**Sessions (who is calling)**

The website and the **Android app** use the cookies below (see
[The Android app](#the-android-app)).

- **The session is an httpOnly cookie**, set by sign-in and by verifying the email, removed by sign-out:
  `qc.session_token` (the session id, signed; its row is in the `sessions` table) and
  `qc.session_data` (a signed copy of the session for 5 minutes, so most requests skip the
  database). Page JavaScript can't read them; the browser sends them with every request (HTTP
  and the WebSocket connection request). Attributes: `HttpOnly; SameSite=Lax; Path=/; Secure`
  (browsers accept `Secure` on `http://localhost` too).
- **Lifetime:** 7 days, renewed by use (at most once a day the expiry moves 7 days ahead and the
  cookie is set again). So only 7 days without using the app signs a user out. There is no
  separate renewal call.
- **One player per browser**, as all tabs share the cookies: a browser is one user at a time.
  To play yourself, use two browsers or a private window.
- **Passwords:** 8 characters to 72 bytes (bcrypt uses only the first 72 bytes: 72 letters,
  digits or symbols, fewer for other alphabets).
- **One device per account** (PR #163): signing in (or verifying the email) ends the account's other sessions,
  on any device (website, Home Screen app, Android app). The old device's open game connection
  stays until the new device opens the game, which takes it over (`4410`, #220); a reconnect
  from the old device gets `4409` (`Signed in on another device`), and its next request gets
  `401 SIGNED_IN_ELSEWHERE` (`Signed in on another device`), so it can say why it was signed out.
  A game in progress goes on: the new device opens it and plays (the 1-minute "away" rule covers
  the switch).
- **Sign-out** deletes the session row; an open WebSocket connection stays (#220) and a reconnect gets `4401`. Because of the 5-minute `qc.session_data`
  copy, a copied cookie pair can still pass HTTP checks for up to 5 minutes after sign-out; the
  WebSocket always reads the database. Only HTTP requests renew a session (a WebSocket can't
  deliver the new cookie).
- **No other account routes:** the old `POST /auth/signup`, `/auth/login`, `/auth/refresh` and
  `/auth/logout` (temporary wrappers around better-auth) were removed in GitHub issue #161:
  `404 ROUTE_NOT_FOUND`. A client picks the sign-in route itself: an email address
  (`name@domain.ending`) signs in by email, anything else by username (a username may contain
  `@` without being an email address).
- **Players in a game** are `{ name }` (the username). Account ids are never sent to browsers:
  the server tells a page which side it plays with `yourColor`.
- **Errors:** no session (no cookie, an expired or deleted session, or a bad signature) →
  `401 MISSING_TOKEN`: sign in again. Most requests may trust the 5-minute cookie cache
  (`qc.session_data`); starting a game (`POST /games`, `POST /games/bot`) reads the session from
  the database, so a deleted account or an ended session can't start one with a copied cookie
  (GitHub issue #215).
- **Calls from another domain** (frontend at `chess.example.com`, API at
  `chess-api.example.com`): list the frontend in `CORS_ORIGINS`; the browser must call with
  `credentials: 'include'`. `*` is not accepted.
- **CSRF protection:** requests that change something (`POST`, `DELETE`) and every WebSocket
  connection must come from the backend's own origin or one in `CORS_ORIGINS`. Otherwise
  `403 FORBIDDEN_ORIGIN` (the WebSocket: refused with HTTP 403), also without an `Origin`
  header: browsers always send one there. Reading (`GET`) needs no `Origin`.

**Games**

<a id="public-and-private-games"></a>**Public and private games** (GitHub issue #201). Every game
is `private` unless its creator asks for `public` (`POST /games`, `POST /games/bot`); it never
changes. Every game view carries `visibility` and `spectators` (how many watch it now, each
signed-in user once). `GET /games/:id`, always with a session:

| Who is asking                        | Game                        | Answer                                                                                                                                                                                                                                                                                           |
| ------------------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a player                             | waiting or being played     | `200 { ...game, role: "player", yourColor }`                                                                                                                                                                                                                                                     |
| anyone else                          | waiting (private or public) | `200` a preview: `{ role: "visitor", gameId, status, visibility, creator, creatorColor, timeControl, canJoin: true, canWatch }`; never moves or clocks. `canWatch` is `true` for a public game (the Spectate list watches through it; the app offers a link or code visitor only the seat, #247) |
| anyone else                          | public, being played        | `200 { ...game, role: "spectator", yourColor: null }`                                                                                                                                                                                                                                            |
| anyone else with a game of their own | any                         | `409 GAME_IN_PROGRESS`, `details: { gameId, status }` of theirs (one game per player, #175, #207): checked before the rows below                                                                                                                                                                 |
| anyone else                          | private, being played       | `403 GAME_PRIVATE` ("This game is private"). This says a game exists with that id: the maintainer's choice, over #188's 404                                                                                                                                                                      |
| anyone                               | none (or finished)          | `404 GAME_NOT_FOUND`                                                                                                                                                                                                                                                                             |

Admins get no special access. A visitor who chose to watch connects to the game WebSocket as a
spectator ([websocket.md](websocket.md#spectators)); a spectator can't take the empty seat
(#243: watching is its own path). Joining is only over the
WebSocket: there is no `POST /games/:id/join` ([websocket.md](websocket.md#joining-and-watching)). Analysis stays the players'
own (`/me/past-games`); watching gives no engine help.

- `POST /games` body: `{ "color": "white" | "black" | "random", "visibility": "public" | "private" }`
  (both optional; default `random`, decided by the server at creation, and `private`). The
  creator takes that seat; the other stays empty. `visibility` is fixed for the game's life
  (GitHub issue #201): see [Public and private games](#public-and-private-games).
- **Play** (GitHub issue #242): `POST /games/play`, no body, pairs you with whoever else
  is looking for a game.
  - **Someone is looking** (a search waiting, its player still connected): you take its empty
    seat and the game starts for both: `201` with `status: "active"`. Several waiting (rare): one at random, #249.
  - **Nobody:** a new search for you (colour random, 10+0): `201` with `status: "waiting"` and
    `searchMsLeft`, the time left to find someone (`PLAY_SEARCH_TIMEOUT_MS`, default 5 minutes).
    Open the game's WebSocket as for any game: when someone is matched, `game_state` turns
    `active`. No one in time: the connection closes with `4001` "No opponent found".
  - **Leaving cancels it:** once the search's page has connected, closing it removes the search at
    once (before the first connection, the usual minute). `DELETE /games/:id` cancels it too.
  - Play games are always **public** (`visibility: "public"`: watchable live, public replay) and
    carry `matchmaking: true` for their life. Never against yourself or the computer.
  - **A search is only yours:** to anyone else its id answers `404 GAME_NOT_FOUND` (WebSocket
    `4404`): it can't be joined or watched by link or code. Once matched it is a public game.
  - `409 GAME_IN_PROGRESS` (you have a game, your own search too, #175); `503 TOO_MANY_LIVE_GAMES`
    (no slot for a new search: being matched needs none); `429 RATE_LIMITED` past 20 a minute.
- **Live game limit:** the server holds at most `MAX_LIVE_GAMES` games at once (from `.env`):
  waiting and being played (a finished game leaves memory once it is saved, #177, #221). At the limit,
  `POST /games` and `POST /games/bot` answer `503 TOO_MANY_LIVE_GAMES` ("Too many live games are
  being played. Wait for some time to start a new game."; before #175 a bot game said `BOT_BUSY`
  here). Joining a waiting game still works. A slot is free again
  once a game leaves memory.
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
    "bot": null,
    "takebacks": 0,
    "matchmaking": false,
    "searchMsLeft": null,
    "hintsUsed": 0,
    "hintsLeft": null,
    "assisted": false,
    "createdAt": "2026-12-05T06:16:50.156Z",
    "startedAt": null,
    "endedAt": null,
    "firstMoveMsLeft": null,
    "disconnectMsLeft": { "white": null, "black": null }
  }
  ```
  `status` is `waiting` (one seat empty), `active` (both seats taken) or `finished` (see
  `result`, and [Game endings](websocket.md#game-endings)). `fen` is the board position in FEN, the standard
  one-line text format for a chess position. `clock`, `firstMoveMsLeft` and `disconnectMsLeft`
  are times left **at the moment the response was sent** (see [Clocks](websocket.md#clocks)).
- **Bot games** (GitHub issue #60; created through `POST /games/bot` from #62): `bot` is
  `{ "color": "black", "name": "Vera · Level 5", "level": 5, "elo": 1650, "characterId": "vera" }`
  (`level` null for a custom Elo, `elo` null at full strength) and the bot's seat shows the same
  name. `characterId` is the named opponent (#141; `"custom"` for a custom Elo, null for games
  from before characters, whose name stays "Stockfish · Level 5"): its artwork and text are in
  `GET /bots`. In a
  game between two people `bot` is `null`. `takebacks` counts takebacks (#94, over the
  WebSocket) and hints are counted in `hintsUsed`, with `hintsLeft` the hints still allowed (#142;
  `null` in a game between people). `assisted` is `true` once there was a takeback or a hint
  (such a game isn't counted in the stats). No engine output (evaluations, lines) is ever sent. `/me/game`, `/me/past-games` and
  `/me/past-games/:id` carry `bot` and `takebacks` too.
- **Game ids** are 8 characters without look-alikes (no `0 O o 1 I l`), e.g. `FASBwuRQ`. Share
  the id (or a link containing it) with the opponent.
- **Joining** takes the empty seat and makes the game `active`. Joining a game you are already in
  returns it unchanged (safe for retries).
- **A waiting game is removed** when its creator has had no connection to it for 1 minute (tab
  closed, page left; counted from creation until their page connects). Its link then gives
  `404 GAME_NOT_FOUND`. A cleanup every 4 hours also removes any game still waiting after 4 hours.

## The Spectate list

GitHub issue #243. `GET /games/spectate` (signed in): the live games anyone may watch, for the
lobby's Spectate list. Asked every 10 s while the list is open: 30 a minute per player, then
`429 RATE_LIMITED`.

- **Listed:** public games (Spectators On) being played, against a person or the computer, most
  watched first, then the most recently started; then public games by link waiting for their
  second player, newest first. At most 100 (waiting games are dropped first).
- **`?waiting=false`** leaves the waiting ones out (the list's "Hide waiting games", on by default
  in the app). `true` or nothing: included. Anything else: `400 VALIDATION_ERROR`.
- **Never listed:** private games, Play searches (#242), finished games still being saved, your
  own game.
- **A tile** (no moves or clocks; open the game to watch it, as a spectator):
  ```json
  {
    "games": [
      {
        "gameId": "k7Fq2xPa",
        "status": "active",
        "white": { "name": "alice" },
        "black": null,
        "bot": { "color": "black", "name": "Pip", "level": 1, "elo": null, "characterId": "pip" },
        "timeControl": { "initialMs": 600000, "incrementMs": 0 },
        "moves": 12,
        "spectators": 3,
        "createdAt": "2026-12-28T10:00:00.000Z",
        "startedAt": "2026-12-28T10:00:00.000Z"
      }
    ]
  }
  ```
  `white` / `black`: a name, or `null` for an empty seat (`status: "waiting"`) or the computer's
  seat (`bot`, "vs computer").
- A game may end between the list and the click: opening it then answers as for any finished
  game (`404`, its replay in public games).

## Public replays and player profiles

GitHub issue #202 (epic #203). A game's visibility is chosen at creation (#201), saved with the
finished game (`games.visibility`) and never changed: no route changes it. Games saved before
#202 are private. Every route here needs a session and shares one limit of **60 requests a
minute per player** (`429 RATE_LIMITED` with `Retry-After`), against scraping.

- **`GET /public-games/:id`** → `200`:
  `{ gameId, visibility, white, black, result, timeControl, finalClock, finalFen, movesPlayed,
moves, bot, assisted, takebacks, hintsUsed, youPlayed, startedAt, endedAt }`. `moves` as in
  past games (SAN, squares, clock); the positions are worked out by the app as for Past games.
  `white` / `black` are `{ name, profile }`: the name played under, and the username to link to,
  or `null` for the computer, a banned account or an account that no longer exists.
  - A **public** game: for anyone signed in. A game **you played**, public or private: the same,
    with `youPlayed: true`, so the app opens your own Past games page (which has analysis).
  - `404 GAME_NOT_FOUND`: no such saved game, or someone else's private game (a saved private
    game reveals nothing; a _live_ one is `403`, #201). A game that ended a moment ago may be
    `404` until its save is written: try once more. `400` for a malformed id.
  - **No analysis** and no PGN for anyone else: that stays in `/me/past-games/:id` for players.
- **`GET /players/:username`** → `200 { username, joinedAt, stats: { human, bot } }`. Each of
  `human` and `bot` is `{ played, wins, losses, draws }`, counted as `GET /me/stats` counts them
  (aborted and assisted games left out), private games included as counts only. Any case finds
  the player. `404 PLAYER_NOT_FOUND`: no such account, or banned (until the ban ends), so abusers
  aren't showcased. `400` for a malformed username.
- **`GET /players/:username/public-games?cursor=&limit=`** → `200 { games, nextCursor }`: the
  player's public games, newest first (by end time, then id). Each:
  `{ gameId, color, opponent: { name, profile }, bot, result, outcome, timeControl, movesPlayed,
assisted, endedAt }` from that player's side. `limit` 1–50 (20). `nextCursor` is opaque: pass
  it back as `cursor` for the next page; `null` on the last. Keyset paging, never an offset.
  `404 PLAYER_NOT_FOUND` as above; `400 VALIDATION_ERROR` for a bad `limit` or `cursor`. Both
  players' profiles list the same game. Only private games: `{ games: [], nextCursor: null }`.
- **Never returned:** user ids, emails, session data, or a private game's id to a non-player.

## Games against the computer

GitHub issue #62. Bot games are on when `BOT_GAMES_ENABLED=true` and the engine runs (Stockfish
installed, #63). The rules of play (the bot's clock, no draw offers, aborted games) are
in [websocket.md](websocket.md#bot-games).

**`GET /bots`** (public, `Cache-Control: public, max-age=300`; `max-age=30` while unavailable)
is what the setup screen renders from:

```json
{
  "enabled": true,
  "engine": { "name": "Stockfish 17" },
  "characters": [
    { "id": "pip", "name": "Pip", "level": 1, "approxElo": 400, "style": "aggressive",
      "tagline": "All attack, no plan.", "bio": "…", "avatarKey": "pip" },
    …
    { "id": "custom", "name": "Custom", "level": null, "approxElo": null, "style": "balanced", … }
  ],
  "levels": [
    { "level": 1, "name": "Beginner", "approxElo": 400, "description": "Just learning: …" },
    …
    { "level": 8, "name": "Maximum", "approxElo": null, "description": "The full engine, …" }
  ],
  "custom": { "eloMin": 1320, "eloMax": 3190, "thinkMsMin": 200, "thinkMsMax": 1500, "thinkMsDefault": 1000 },
  "timeControls": [{ "initialMs": 600000, "incrementMs": 0 }],
  "hintsPerGame": 3
}
```

`enabled: false` (switched off, or the engine can't run) comes with `engine: null` and
`custom: null`; the levels are always listed. `custom`'s Elo range is the engine's own (from its
handshake). `hintsPerGame` is the hints allowed in each game (#142).

`characters` (#141): one named opponent per level, then the custom strength (`level` null,
chosen with an `elo`). `style` is `balanced`, `aggressive`, `solid`, `tactical` or
`positional`; the frontend draws each one by `avatarKey` (no image URLs). `levels` stays for one
release, for apps from before characters. How a style plays: [bot-strength.md](bot-strength.md#characters).

**`POST /games/bot`** (logged in) body: `{ "characterId": "pip" … "zenith" }` (#141),
`{ "level": 1–8 }` (that level's character; kept for one release) **or** `{ "elo":
eloMin–eloMax, "thinkMs"?: thinkMsMin–thinkMsMax }` (the custom strength), plus `"color"?: "white" | "black" | "random"` (default
random) and `"timeControl"?` (only `{ "initialMs": 600000, "incrementMs": 0 }` for now). It
answers `201` with the same game shape as `POST /games`, already `active`, with `bot` set. Then
connect to `/ws/games/<gameId>` as for any game; if the bot is White, its first move is on the
way.

| Status | Code                  | When                                                                                                                                                                                       |
| ------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 400    | `VALIDATION_ERROR`    | an unknown `characterId`, a level outside 1–8, an Elo or think time out of range, more than one of character / level / Elo or none, `thinkMs` without an Elo, a bad colour or time control |
| 401    | `UNAUTHORIZED`        | no session                                                                                                                                                                                 |
| 409    | `GAME_IN_PROGRESS`    | you already have a game, against a person or the computer (#175): `details: { gameId, status }` is it ("Continue")                                                                         |
| 503    | `BOT_UNAVAILABLE`     | bot games are switched off, or the engine can't run                                                                                                                                        |
| 503    | `TOO_MANY_LIVE_GAMES` | the server holds `MAX_LIVE_GAMES` games, as for `POST /games` (checked with the rules for every create and join, #175)                                                                     |
| 503    | `BOT_BUSY`            | `MAX_BOT_GAMES` bot games are being played; `Retry-After: 30`                                                                                                                              |

`/me/game` is your bot game with `bot` set, so the app can offer "Continue".

## The Android app

Frontend epic #135. The app bundles the web build and serves it as `https://chess.quadtekk.in`,
the website's own address, so the API's cookies are first-party there too: it signs in, calls
the API and opens WebSockets exactly like the website. There is no app-only route, header or
token. (Until GitHub issue #157 the app ran on `https://localhost` with its own token login,
#99; apps before 1.0.12 can't reach the API any more and must be updated.)

The native app ends its User-Agent with `QuickChessAndroid/<version>` (GitHub issue #145), on
HTTP requests and WebSocket upgrades alike. It only gives the version, for the minimum version
below and Insights.

## Apps: minimum version

GitHub issue #100. A breaking API change must never leave installed apps silently broken, so
the server can refuse apps older than `MIN_ANDROID_VERSION` (the native `versionName`, for
example `1.4.0`; not set = every version is served):

- **Every app request** below the minimum → `426 UPGRADE_REQUIRED` with
  `details: { minVersion, downloadUrl }`, before anything else (also on login). The app shows an
  "Update the app" screen with the link. Versions are compared number by number: `1.10.0` is
  newer than `1.9.0`; a suffix like `-debug` is ignored.
- **WebSockets:** below the minimum the connection closes with **`4426`**, reason = the minimum.
- **`GET /app/version`** (public, never 426): `{ android: { minVersion, latestUrl } }`
  (`minVersion` is `null` when not set), so the app can check before logging in.
- **Websites** (no app User-Agent) are never affected. `/health` is never 426.

## Insights

GitHub issue #106. How QuickChess is doing, for the frontend's Insights page. **Logged-in players
only** (`requirePlayer`), **30 requests a minute per player** (then `429 RATE_LIMITED` with
`Retry-After`). Answers hold counts, shares and timings only: never a player's id, name or email.
Live numbers come from this server's memory (lost on a restart); totals come from the database.

- **`GET /insights/summary`** → 200, computed at most every 10 s (`Cache-Control: private,
max-age=10`):
  - `players`: `online` (a game open, or an API call in the last 5 minutes), `onlineByClient`
    (`website` / `home-screen` / `android`), `inGames`, `accounts` (`total`, `new24h`,
    `new7d`, `new30d`), `active` (played a saved game: `last24h`, `last7d`, `last30d`),
    `returning7d` (active in the last 7 days and played before);
  - `games`: `live`, `waiting`, `maxLiveGames`,
    `startedSinceServerStart`, `finishedSinceServerStart`, `started` (24 h / 7 d / 30 d),
    `results30d` (`white` / `black` / `draw`), `endReasons30d` (by `GameEndReason`),
    `length30d` (`averageMoves`, `medianMoves` in half-moves, `averageMinutes`,
    `medianMinutes`, over games with a move; `null` without), `rematchRate30d` (0–1 or `null`;
    only games saved before #177 can be rematches, so it falls to 0);
  - `server`: `version`, `commit` (`GIT_COMMIT`, or `null`), `nodeVersion`, `startedAt`,
    `uptimeSeconds`, `memory` (`rssMb`, `heapUsedMb`, `heapTotalMb`), `eventLoopDelayMs`
    (`p50`, `p99`, `max`, last minute), `database` (`status` `up`/`down`, `queryMs`),
    `connections` (open WebSockets), `traffic` (last 5 minutes: `requestsPerMinute`,
    `responseMs` `p50`/`p95`/`p99`, `clientErrorRate`, `serverErrorRate`; last hour:
    `rateLimitedLastHour`, `requestsLastHourByClient`, `perMinute` [`at`, `requests`,
    `serverErrors`, `p95`]). `/health`, `/admin` and `/insights` are not counted.
  - `apps`: `requestsLastHourByClient`, `androidVersions` (`[{ version, players }]`, players
    seen with the app in the last 7 days, newest version first), `minAndroidVersion`.
- **`GET /insights/trends?range=24h|7d|30d&utcOffset=<minutes>`** → 200, computed at most every
  60 s per range and offset. `utcOffset`: how far the viewer's clock is ahead of UTC (India:
  `330`; whole quarters of an hour, −720 to 840; default 0), so hours and days start on the
  viewer's clock. Bad values → `400 VALIDATION_ERROR`.
  - `activity`: every step (hours for 24 h and 7 d, days for 30 d; `bucketSeconds`) with
    `start` (Unix seconds), `games`, `signups`, `activePlayers`; empty steps are 0.
  - `previous`: `games` and `signups` over the period before (for "change against the
    previous period").
  - `live`: the 5-minute snapshots averaged per `liveStepSeconds` (5 min / 30 min / 2 h):
    `onlinePlayers`, `liveGames`, `waitingGames`, `connections`, `requestsPerMinute`,
    `p95Ms`, `serverErrorRate`. Steps without a snapshot are left out.
  - `gamesByHour`: `{ from, counts }`, games started per hour over the last 28 days, for the
    busiest-hours heatmap.
- **Clients:** the Android app is known by its `QuickChessAndroid/<version>` User-Agent (#145);
  the Home Screen app sends
  `X-QuickChess-Surface: home-screen` on every request; anything else counts as the website.

## Admin API

GitHub issue #133, for the frontend's admin area (FE #153). **Admins are normal accounts** with
`role: "admin"` (better-auth's admin plugin): they sign in and out through `/api/auth` like
players, with the same session cookie, and can play. The default admin is created at startup from
`ADMIN_USERNAME`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` if no account has that username or email.

Every `/admin/*` route is behind `requireAdmin`, which reads the session **from the database on
every request** (not the 5-minute cookie cache), so a signed-out or banned admin is refused at
once (GitHub issue #8): no session → `401 ADMIN_LOGIN_REQUIRED`; a session whose account isn't an
admin → `403 NOT_AN_ADMIN`. Unknown `/admin/…` paths also answer one of those before `404`.

| Method + URL                                        | Success                                                                                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /admin/session`                                | `200 { username, role }`: which screen to show (with the 401 / 403 above)                                                                        |
| `GET /admin/live`                                   | `200 { serverStartedAt, games, playersInGames, spectators, bots }` from this server's memory                                                     |
| `GET /admin/bots?range=7d\|30d&utcOffset`           | `200 { range, from, totals, byOpponent, perDay }`: saved bot games (#95)                                                                         |
| `GET /admin/logs`                                   | `200 { entries, hasMore }`, newest first                                                                                                         |
| `GET /admin/logs/summary`                           | `200` totals, time buckets, by service, problems, endpoints                                                                                      |
| `GET /admin/users`                                  | `200 { users, total, page, pageSize }`, newest accounts first                                                                                    |
| `POST /admin/users/:username/ban`                   | `200 { user }`: banned and signed out everywhere                                                                                                 |
| `POST /admin/users/:username/unban`                 | `200 { user }`                                                                                                                                   |
| `POST /admin/users/:username/end-sessions`          | `204`: signed out everywhere (not banned)                                                                                                        |
| `POST /admin/test-email` `{ to, subject, message }` | `200 { sent }`: one email through SES, to check its settings (#134); `sent: false` when they are missing; `502 EMAIL_NOT_SENT` with SES's reason |

**Bot monitoring (#95).** `/health/ready`'s `engine` is `off` (bot games switched off), `ready`,
`degraded` (a process restarted in the last minute) or `unavailable` (bot creation answers
`503 BOT_UNAVAILABLE`); the server stays ready whatever it says, because games between people
don't need the engine. `engineVersion` is e.g. "Stockfish 17", or null.

`/admin/live`'s `bots` (the engine and games from this server now; `last24h` from the database plus the games being played, #234):

- `enabled`; `engine`: `state`, `reason`, `kind`, `version`, `size`, `started`, `busy`,
  `queued`, `restartsLastMinute`, `restartsLast24h`;
- `games`: `active` against `maxBotGames` (MAX_BOT_GAMES), `searching` (bot moves being searched);
- `last24h`: `started`, `startedByLevel` (`"1"`–`"8"`, `"custom"`), `startedByCharacter`
  (`"none"` without one), `aborted`: the saved bot games started in the last 24 hours, plus
  those being played now. They survive a restart. Aborts aren't split by cause (it isn't saved):
  the logs say why.

For alerts (#76): `engine.state = "unavailable"`, `last24h.aborted` rising, or the
`bot engine failed again: game aborted` error log.

`/admin/bots` reads the saved games started in the range (default `30d`; `utcOffset` in minutes,
−840 to 840, so a day starts at the admin's midnight). `totals` and each `byOpponent` entry
(`characterId`, `level`: null for none or a custom Elo; most played first) have `games`, `aborted`,
`playerWins`, `botWins`, `draws`, `hintsUsed`, `takebacks`, `assisted`, and `completionRate`,
`abortRate`, `averageHints`, `averageTakebacks`, `assistedShare` (null without games). `perDay`:
`{ start (Unix seconds), games }`, empty days left out. Counts only: never a player. Admin only
(not on Insights).

- **Logs:** `range=1h|24h|7d|30d` (24h), `level=info|warn|error`, `service`, `search` (any
  text in an entry, up to 200), `utcOffset` (minutes, −840 to 840); the list also takes
  `before` (the last entry's id, for the next page) and `limit` (1–200, 50). Never saved on the
  test database, so empty there.
- **Users:** `search` (part of a username, up to 100), `page` (1–10 000, 1), `pageSize` (1–100,
  20). A user is `{ username, email, role, banned, banReason, banExpires, createdAt }`; no ids.
- **Ban:** body `{ reason, days? }`. `reason` is required (1–200 characters): the player sees it
  when signing in (`403 BANNED_USER`, "Your account is suspended until 30 Dec 2026: cheating";
  by username or email; only with the right password).
  `days` 1–3650; without it the ban lasts until an admin lifts it. An expired ban is cleared at
  the next sign-in. The account's sessions are deleted; an open game connection stays (#220),
  and a reconnect is refused (`4401`), so a banned player who leaves loses by the disconnect rule.
- **Errors:** unknown username → `404 USER_NOT_FOUND`; another admin (or yourself) →
  `403 TARGET_IS_ADMIN`; bad input → `400 VALIDATION_ERROR`. Every action is logged with the
  admin's username.
- better-auth's own admin routes (`/api/auth/admin/*`) are switched off: these are the only way
  in.
