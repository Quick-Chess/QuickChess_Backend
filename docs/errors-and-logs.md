# Errors and logs

[← Back to the README](../README.md)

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

## Throwing errors in your code

```ts
import { NotFoundError } from '../lib/errors/index.js';

throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
```

Available classes: `BadRequestError` (400), `ValidationError` (400), `UnauthorizedError` (401),
`ForbiddenError` (403), `NotFoundError` (404), `ConflictError` (409),
`InternalError` (500). Adding a new kind = one new class in
[http-errors.ts](../src/lib/errors/http-errors.ts).

Anything else that is thrown (a bug, a failed outside API call) becomes `500 INTERNAL_ERROR`. The
real message is **never** sent to the client; it is logged with its stack trace.

## Codes used so far

| Status | Code                      | When                                                                                                                                                                               |
| ------ | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`        | Input failed a zod schema                                                                                                                                                          |
| 400    | `INVALID_JSON`            | Body is not valid JSON                                                                                                                                                             |
| 400    | `MALFORMED_URL`           | URL has broken encoding (e.g. `%E0`)                                                                                                                                               |
| 401    | `MISSING_TOKEN`           | No session, or it expired or ended: sign in again (#131)                                                                                                                           |
| 401    | `SIGNED_IN_ELSEWHERE`     | The session was ended by a sign-in on another device (one device per account)                                                                                                      |
| 401    | `INVALID_CREDENTIALS`     | `/auth/login`: wrong username/email or password                                                                                                                                    |
| 401    | `ADMIN_LOGIN_REQUIRED`    | `/admin/*` without a session (#133)                                                                                                                                                |
| 403    | `NOT_AN_ADMIN`            | `/admin/*` with the session of an account whose role isn't `admin` (#133)                                                                                                          |
| 403    | `TARGET_IS_ADMIN`         | Banning, unbanning or ending the sessions of another admin (#133)                                                                                                                  |
| 403    | `BANNED_USER`             | Sign-in (`/api/auth`, and the temporary `/auth/login`) by a banned account with the right password; the message gives the reason and end date (#133). A wrong password stays `401` |
| 403    | `NOT_A_PLAYER`            | Cancelling a game you are not in                                                                                                                                                   |
| 403    | `FORBIDDEN_ORIGIN`        | POST/DELETE from a page whose origin isn't allowed (CSRF check)                                                                                                                    |
| 404    | `ROUTE_NOT_FOUND`         | No route for this method + URL                                                                                                                                                     |
| 404    | `GAME_NOT_FOUND`          | No game with this id (or it was removed)                                                                                                                                           |
| 404    | `USER_NOT_FOUND`          | Admin API: no account with this username (#133)                                                                                                                                    |
| 409    | `USERNAME_TAKEN`          | Sign-up: username already used                                                                                                                                                     |
| 409    | `EMAIL_TAKEN`             | Sign-up: email already registered                                                                                                                                                  |
| 409    | `GAME_FULL`               | Joining a game that already has two players                                                                                                                                        |
| 409    | `GAME_NOT_WAITING`        | Cancelling a game someone has already joined                                                                                                                                       |
| 409    | `BOT_GAME_LIMIT`          | `POST /games/bot` while you have an active bot game; `details: { gameId }` (#62)                                                                                                   |
| 409    | `NOT_ALLOWED_IN_BOT_GAME` | A rematch message in a game against the computer (#61)                                                                                                                             |
| 426    | `UPGRADE_REQUIRED`        | App older than `MIN_ANDROID_VERSION`; `details: { minVersion, downloadUrl }`                                                                                                       |
| 429    | `RATE_LIMITED`            | Too many Insights requests (30/min), or bot games started (30/hour, #62); `Retry-After`                                                                                            |
| 413    | `PAYLOAD_TOO_LARGE`       | Body over 100 kb                                                                                                                                                                   |
| 415    | `UNSUPPORTED_ENCODING`    | Body is compressed in a way the server can't read                                                                                                                                  |
| 500    | `INTERNAL_ERROR`          | A bug or an unexpected failure                                                                                                                                                     |
| 503    | `TOO_MANY_LIVE_GAMES`     | Creating a game while the server holds `MAX_LIVE_GAMES` games                                                                                                                      |
| 503    | `BOT_UNAVAILABLE`         | `POST /games/bot` while bot games are off (`BOT_GAMES_ENABLED`) or the engine can't run (#62)                                                                                      |
| 503    | `BOT_BUSY`                | `POST /games/bot` at `MAX_BOT_GAMES` bot games or `MAX_LIVE_GAMES` games; `Retry-After: 30` (#62)                                                                                  |

**better-auth (`/api/auth/*`, GitHub issue #130)** answers with its own, flatter shape,
`{ "code": "…", "message": "…" }` (no `error` wrapper, no `requestId`); the frontend reads them
from FE #123 on. Its own codes include `INVALID_USERNAME_OR_PASSWORD` /
`INVALID_EMAIL_OR_PASSWORD` (401), `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL` (422),
`USERNAME_IS_ALREADY_TAKEN` and `PASSWORD_TOO_SHORT` (400), `INVALID_ORIGIN` (403, a cookie
request from a page other than the website). A body over 100 kB gets ours, `413 PAYLOAD_TOO_LARGE` in the standard
shape (it is refused before better-auth). Ours, from the hook in `src/auth/auth.ts`:

| Status | Code                | When                                                                                                                                                       |
| ------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `PASSWORD_TOO_LONG` | A password over 72 bytes (bcrypt would ignore the rest): sign-up, sign-in, change, reset or verify password (`password`, `newPassword`, `currentPassword`) |
| 400    | `VALIDATION_ERROR`  | Sign-up breaks a `/auth/signup` rule or uses a reserved username; `message` is the first problem, `details` lists each one as `{ path, message }` (#172)   |

better-auth's own log lines go to the `auth` service; their extra arguments are laid out as
top-level fields (`src/auth/log-context.ts`) so the usual redaction applies.

WebSocket errors use the same codes where they mean the same thing (`GAME_NOT_FOUND`,
`INTERNAL_ERROR`), plus `INVALID_MESSAGE`, `NOT_AUTHENTICATED`, `RATE_LIMITED`, `NOT_A_PLAYER`,
`GAME_NOT_ACTIVE`, `GAME_OVER`, `NOT_YOUR_TURN`, `ILLEGAL_MOVE`, `DRAW_TOO_EARLY`,
`DRAW_ALREADY_OFFERED`, `NO_DRAW_OFFER`, `GAME_NOT_FINISHED`, `REMATCH_ALREADY_OFFERED`,
`NO_REMATCH_OFFER` and `NOT_ALLOWED_IN_BOT_GAME` (409: a rematch message in a game against the
computer, #61), and for takebacks (#94): `NOT_A_BOT_GAME` (409, a game between people),
`TAKEBACK_NOT_AVAILABLE` (409, no move of the player's to take back) and `TAKEBACK_TOO_SOON` (429,
one a second), and for hints (#142): `HINT_LIMIT_REACHED` (409, all 3 used) and
`HINT_NOT_AVAILABLE` (409, with `details: { retryable }`: not the player's move, one already
searching, the position changed, or the engine was busy, failed or is off). A WebSocket `error`
carries `details` when the error has them. See [WebSocket](websocket.md) for those and the close
codes.

Hint logs (`service: bot-hints`, #142): `hint served` (info: `gameId`, `ply`, `hintsUsed`,
`searchMs`, `waitedMs`), `hint dropped: the game moved on` (info) and `hint failed` (warn:
`code`, `message`). `getHintCounts()` (requested, served, dropped, failed) is for monitoring (#95).

A connection whose session ends closes with `4409` (`TOKEN_EXPIRED` in `protocol.ts`) and an
`info` log: `websocket closed: signed out` at once on sign-out, `websocket closed: signed in on
another device` at once when the account signs in elsewhere (with auth's `signed in on another
device: other sessions ended`), `websocket closed: account suspended` at once when an admin
bans the account (#133), or `websocket closed: session expired` when it ran out. A player in a game may finish it: a session that runs out while its
game is waiting or being played is read again only when the game finishes (PR #163 review), so
that log then comes right after the game. `websocket session check failed` is an `error` when
the check on connect fails (the connection closes with `1011`, the server goes on) and a
`warn` when a later check fails (the connection stays; the next heartbeat tries again).

## Logs

- Each request produces **one** log line: method, URL, status, client IP, duration, request ID,
  and the error `code` if there was one. (IP addresses can count as personal data, e.g. under
  GDPR. Check how long you keep logs.) Successful `/health` and `/admin` requests are not logged: health
  checks would flood the logs, and looking at the admin pages would add to them.
- Admin actions (#133, `info`): `admin banned a user` (`bannedUsername`, `days`, `reason`),
  `admin unbanned a user`, `admin ended a user's sessions`; at startup `default admin created`, or
  the `error` `default admin not created: …` when a player already has `ADMIN_USERNAME` or
  `ADMIN_EMAIL`.
- Every entry is written as one JSON line, locally and in production; there are no levels to
  switch off.
- Entries are also saved in the database's `logs` table every 2 seconds (the admin API's
  `/admin/logs` reads them), **except on the shared test database** (`USE_TEST_DATABASE=true`): there they are
  only in the console, because that database is public and saving would keep it awake.
- Bugs (500s) also get a separate `unhandled error` line with the stack trace.
- Bot games (#60, #61, service `bot-player`):
  - `bot engine failure: retrying` (`warn`) and `bot engine failed again: game aborted`
    (`error`), each with `gameId`, `code`, `message` and the move `token`: the engine crashed,
    overran, was busy or unavailable, or answered an illegal move. The first failure on a move is
    retried, the second aborts the game.
  - `bot ran out of time` (`warn`: the player won on time; `searchRunningMs` of a search still
    under way, `lastQueueWaitMs` and `lastSearchMs` of the last answered one). Many of these
    mean the engine pool is too small for the load.
  - `bot answered a draw offer` (`info`, with `accepted` and `basis`: `evaluation`,
    `repeat_offer`, `material` or `engine_error`), and `bot draw evaluation failed: declined`
    (`warn`).
  - `bot move dropped: the game moved on` (`info`: a late answer, never applied).
  - Service `games`: `bot game created`, and `bot game aborted: no opening move` (`info`),
    `bot game refused: server busy` (`warn`, with the bot and live game counts and limits).
  - Service `bots` (#62): `bot games unavailable: the engine cannot run` (`warn`, with the
    reason); service `server`: `bot games are on but the engine did not start` (`error`, at
    startup).
- A game needs one real player (#166): `a game without one real player was refused` (service
  `games`, `error`, with `gameId`: a game that would be computer against computer was stopped as
  it started, and removed; the request gets `500 INTERNAL_ERROR`), and `a game without one real
player was not saved` (service `game-records`, `error`, with `gameId`). Either one is a bug.
- Use the logger in your own code: `logger.info('game started', { gameId })`. The request ID is
  added automatically.
- Secrets are hidden automatically: fields named `password`, `passwordHash`, `accessToken`,
  `refreshToken`, `authorization`, `cookie` or `params` are logged as `[redacted]`. This only works for
  top-level field names. To protect another name, add it to `SENSITIVE_KEYS` in
  [console-logger.ts](../src/lib/logger/console-logger.ts).
