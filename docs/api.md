# HTTP API

[← Back to the README](../README.md)

The REST endpoints, how sessions work, and the shape of a game. Live play uses the [WebSocket protocol](websocket.md); errors are described in [Errors and logs](errors-and-logs.md).

| Method + URL             | Session cookie     | Success                                            |
| ------------------------ | ------------------ | -------------------------------------------------- |
| `GET /health`            | —                  | `200 { status: "ok", uptimeSeconds }`              |
| `GET /app/version`       | —                  | `200 { android: { minVersion, latestUrl } }`       |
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
| `POST /ws-tickets`       | a user             | `201 { ticket, expiresAt }` (apps, see below)      |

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

**better-auth: `/api/auth/*` (GitHub issue #130, epic #138)**

The new sign-in system runs next to `/auth`, which the app still uses until the switch-over
(#131). Its routes are better-auth's own ([docs](https://better-auth.com/docs)), for example
`POST /api/auth/sign-in/username` `{ username, password }`, `POST /api/auth/sign-in/email`
`{ email, password }`, `GET /api/auth/get-session`, `POST /api/auth/sign-out`. Passwords are
bcrypt, as on `/auth`; usernames follow the same rules. `POST /api/auth/sign-up/email` is **off**
(`400 EMAIL_PASSWORD_SIGN_UP_DISABLED`) until #131; it will take `{ username, email, password }`
and refuse reserved usernames. Only the website's origin (`CORS_ORIGINS`) may use its cookie
sessions; the apps' come with the bearer plugin (#132). Bodies are JSON (sign-up and email
sign-in also take form bodies), at most 100 kB (`413 PAYLOAD_TOO_LARGE`). Every route that takes a
password refuses one over 72 bytes. `POST /api/auth/update-user` is switched off (404): players
can't rename themselves. Its errors have their own shape: see
[Errors and logs](errors-and-logs.md).

**Sessions (who is calling)**

The website uses the cookies below. The **mobile apps** use tokens instead: see
[Apps: token login](#apps-token-login).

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
  closes with `4409`, also when the token runs out while it is open). The page then calls `POST /auth/refresh`, which sets two new cookies and
  starts the 7 days again, and repeats the request. So only 7 days without using the app logs a
  user out. A refresh token works once: each renewal replaces it.
- **Logout** deletes that device's row; other devices stay logged in. The user's open WebSocket
  connections are closed with `4409`: this browser's can't renew (→ login page), other devices
  renew and reconnect.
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
    "bot": null,
    "takebacks": 0,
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
  `{ "color": "black", "name": "Stockfish · Level 5", "level": 5, "elo": 1650 }` (`level` null
  for a custom Elo, `elo` null at full strength) and the bot's seat shows the same name. In a
  game between two people `bot` is `null`. `takebacks` counts moves taken back (#94; 0 until
  then). No engine output (evaluations, lines) is ever sent. `/me/games`, `/me/past-games` and
  `/me/past-games/:id` carry `bot` and `takebacks` too.
- **Game ids** are 8 characters without look-alikes (no `0 O o 1 I l`), e.g. `FASBwuRQ`. Share
  the id (or a link containing it) with the opponent.
- **Joining** takes the empty seat and makes the game `active`. Joining a game you are already in
  returns it unchanged (safe for retries).
- **A waiting game is removed** when its creator has had no connection to it for 1 minute (tab
  closed, page left; counted from creation until their page connects). Its link then gives
  `404 GAME_NOT_FOUND`. A cleanup every 4 hours also removes any game still waiting after 4 hours.

## Apps: token login

GitHub issue #99. The Android app bundles the web build and runs it on `https://localhost`, a
different site from the API, where the API's cookies are never sent. So apps log in with tokens:

- **Every app request** carries `X-QuickChess-Client: android/<version>` (for example
  `android/1.4.2`, or `android/1.4.2-debug`). A value that isn't a known app and version →
  `400 BAD_CLIENT`. Websites never send it.
- **`POST /auth/signup` and `POST /auth/login`** answer as usual, plus
  `tokens: { accessToken, refreshToken, accessTokenExpiresAt }`, and set **no** cookie. The app
  keeps the tokens in the phone's secure storage.
- **Every protected request:** `Authorization: Bearer <accessToken>`. An expired token →
  `401 TOKEN_EXPIRED`; a fake one → `401 INVALID_TOKEN`; a malformed header →
  `400 BAD_AUTHORIZATION`; a cookie **and** a bearer token on one request →
  `400 MULTIPLE_CREDENTIALS`.
- **`POST /auth/refresh`** with `{ refreshToken }` → `200 { tokens }`. The refresh token rotates
  like the cookie: the old one stops working at once.
- **`POST /auth/logout`** with `{ refreshToken }` → `204`; the app deletes its tokens.
- **WebSocket:** a browser can't put a header on a WebSocket request, and a token in a URL ends
  up in logs, so the app first asks for a **ticket**: `POST /ws-tickets { gameId }` (bearer
  token) → `201 { ticket, expiresAt }`, then connects to `/ws/games/<gameId>?ticket=<ticket>`
  within 30 seconds. A ticket is random (128 bits), for one player and one game, works once,
  and lives only in server memory. `403 NOT_A_PLAYER` / `404 GAME_NOT_FOUND` as usual; more
  than 20 unused tickets, or 30 requests a minute, → `429 RATE_LIMITED`.
- **CORS and CSRF:** the app origins (`APP_ORIGINS`, default `https://localhost`) may call the
  API **without credentials** (no cookies). A POST/DELETE with the client header and no session
  cookie skips the origin check: CSRF needs the browser's cookies, and a custom header from
  another site must pass CORS first. With a cookie, the normal check applies.

## Apps: minimum version

GitHub issue #100. A breaking API change must never leave installed apps silently broken, so
the server can refuse apps older than `MIN_ANDROID_VERSION` (the native `versionName`, for
example `1.4.0`; not set = every version is served):

- **Every app request** (`X-QuickChess-Client: android/<version>`) below the minimum →
  `426 UPGRADE_REQUIRED` with `details: { minVersion, downloadUrl }`, before anything else
  (also on login). The app shows an "Update the app" screen with the link. Versions are compared
  number by number: `1.10.0` is newer than `1.9.0`; a suffix like `-debug` is ignored.
- **WebSockets:** apps add `&client=android/<version>` to the URL (a socket request can't carry
  custom headers); below the minimum the connection closes with **`4426`**, reason = the
  minimum. A `client` value that isn't an app and version → HTTP 400 before the upgrade.
- **`GET /app/version`** (public, never 426): `{ android: { minVersion, latestUrl } }`
  (`minVersion` is `null` when not set), so the app can check before logging in.
- **The cookie-based app** (GitHub issue #145, frontend epic #135): its page runs on
  `https://chess.quadtekk.in` and signs in with the website's cookies, so it sends no
  `X-QuickChess-Client` header. The native app ends its User-Agent with
  `QuickChessAndroid/<version>` instead, on HTTP requests and WebSocket upgrades alike; the
  same 426 / 4426 apply. The header wins when both are present (today's token-based apps). The
  User-Agent only gives the version: such a request is a normal cookie request, never a token one.
- **Websites** (neither) are never affected. `/health` is never 426.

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
  - `games`: `live`, `waiting`, `inRematchWindow`, `maxLiveGames`,
    `startedSinceServerStart`, `finishedSinceServerStart`, `started` (24 h / 7 d / 30 d),
    `results30d` (`white` / `black` / `draw`), `endReasons30d` (by `GameEndReason`),
    `length30d` (`averageMoves`, `medianMoves` in half-moves, `averageMinutes`,
    `medianMinutes`, over games with a move; `null` without), `rematchRate30d` (0–1 or `null`);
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
- **Clients:** the Android app is known by `X-QuickChess-Client` or its `QuickChessAndroid/<version>`
  User-Agent (#145); the Home Screen app sends
  `X-QuickChess-Surface: home-screen` on every request; anything else counts as the website.
