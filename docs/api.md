# HTTP API

[← Back to the README](../README.md)

The REST endpoints, how sessions work, and the shape of a game. Live play uses the [WebSocket protocol](websocket.md); errors are described in [Errors and logs](errors-and-logs.md).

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
- **Game ids** are 8 characters without look-alikes (no `0 O o 1 I l`), e.g. `FASBwuRQ`. Share
  the id (or a link containing it) with the opponent.
- **Joining** takes the empty seat and makes the game `active`. Joining a game you are already in
  returns it unchanged (safe for retries).
- **A waiting game is removed** when its creator has had no connection to it for 1 minute (tab
  closed, page left; counted from creation until their page connects). Its link then gives
  `404 GAME_NOT_FOUND`. A cleanup every 4 hours also removes any game still waiting after 4 hours.
