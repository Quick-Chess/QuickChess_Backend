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

| Status | Code                   | When                                                                                                                                                                                                                                             |
| ------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 400    | `VALIDATION_ERROR`     | Input failed a zod schema                                                                                                                                                                                                                        |
| 400    | `INVALID_JSON`         | Body is not valid JSON                                                                                                                                                                                                                           |
| 400    | `MALFORMED_URL`        | URL has broken encoding (e.g. `%E0`)                                                                                                                                                                                                             |
| 401    | `MISSING_TOKEN`        | No session, or it expired or ended: sign in again (#131)                                                                                                                                                                                         |
| 401    | `SIGNED_IN_ELSEWHERE`  | The session was ended by a sign-in on another device (one device per account)                                                                                                                                                                    |
| 401    | `ADMIN_LOGIN_REQUIRED` | `/admin/*` without a session (#133)                                                                                                                                                                                                              |
| 403    | `NOT_AN_ADMIN`         | `/admin/*` with the session of an account whose role isn't `admin` (#133)                                                                                                                                                                        |
| 403    | `TARGET_IS_ADMIN`      | Banning, unbanning or ending the sessions of another admin (#133)                                                                                                                                                                                |
| 403    | `BANNED_USER`          | Sign-in (by username or email) by a banned account with the right password; the message gives the reason and end date (#133). A wrong password stays `401`                                                                                       |
| 403    | `FORBIDDEN_ORIGIN`     | POST/DELETE from a page whose origin isn't allowed (CSRF check)                                                                                                                                                                                  |
| 404    | `ROUTE_NOT_FOUND`      | No route for this method + URL                                                                                                                                                                                                                   |
| 403    | `GAME_PRIVATE`         | `GET /games/:id` of a private game being played, by someone who isn't one of its players (#201); also the WebSocket's `4403`                                                                                                                     |
| 404    | `GAME_NOT_FOUND`       | No live game with this id: never existed, removed, or finished (a finished game is only in past games, #177); or cancelling a game that isn't yours (#188); `GET /public-games/:id`: no such saved game, or a private one you didn't play (#202) |
| 404    | `USER_NOT_FOUND`       | Admin API: no account with this username (#133)                                                                                                                                                                                                  |
| 404    | `PLAYER_NOT_FOUND`     | `GET /players/:username` (and its public games): no such account, or banned (#202)                                                                                                                                                               |
| 409    | `GAME_FULL`            | Joining a game that already has two players                                                                                                                                                                                                      |
| 409    | `GAME_NOT_WAITING`     | Cancelling a game someone has already joined                                                                                                                                                                                                     |
| 409    | `GAME_IN_PROGRESS`     | Creating, joining or starting a bot game while you have a game, waiting or being played (one per player, #175); also opening someone else's game (`GET /games/:id`, #207; the WebSocket's `4431`); `details: { gameId, status }`                 |
| 426    | `UPGRADE_REQUIRED`     | App older than `MIN_ANDROID_VERSION`; `details: { minVersion, downloadUrl }`                                                                                                                                                                     |
| 429    | `RATE_LIMITED`         | Too many requests on a limited route: Insights (30/min per player, #189); `Retry-After`                                                                                                                                                          |
| 413    | `PAYLOAD_TOO_LARGE`    | Body over 100 kb                                                                                                                                                                                                                                 |
| 415    | `UNSUPPORTED_ENCODING` | Body is compressed in a way the server can't read                                                                                                                                                                                                |
| 500    | `INTERNAL_ERROR`       | A bug or an unexpected failure                                                                                                                                                                                                                   |
| 502    | `EMAIL_NOT_SENT`       | `POST /admin/test-email`: SES refused the email or could not be reached; the message is its own reason (admins only, #134)                                                                                                                       |
| 502    | `EMAIL_RESULT_UNKNOWN` | `POST /admin/test-email`: SES did not answer within 15 seconds, so the email may or may not have been sent (#134)                                                                                                                                |
| 503    | `TOO_MANY_LIVE_GAMES`  | Creating a game (`POST /games` or `POST /games/bot`, #175) while the server holds `MAX_LIVE_GAMES` games                                                                                                                                         |
| 503    | `BOT_UNAVAILABLE`      | `POST /games/bot` while bot games are off (`BOT_GAMES_ENABLED`) or the engine can't run (#62)                                                                                                                                                    |
| 503    | `BOT_BUSY`             | `POST /games/bot` at `MAX_BOT_GAMES` bot games; `Retry-After: 30` (#62)                                                                                                                                                                          |

**better-auth (`/api/auth/*`, GitHub issue #130)** answers with its own, flatter shape,
`{ "code": "…", "message": "…" }` (no `error` wrapper, no `requestId`); the frontend reads them
from FE #123 on. Its own codes include `INVALID_USERNAME_OR_PASSWORD` /
`INVALID_EMAIL_OR_PASSWORD` (401), `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL` (422),
`USERNAME_IS_ALREADY_TAKEN` and `PASSWORD_TOO_SHORT` (400), for an email verification code (#18)
`INVALID_OTP` and `OTP_EXPIRED` (400) and `TOO_MANY_ATTEMPTS` (403, after 3 wrong tries), `INVALID_ORIGIN` (403, a cookie
request from a page other than the website). Over its limits per IP address (#5: sign-in,
sign-up, entering or resending a code, any route) it answers `429` with only `{ "message": "Too many requests. Please try
again later." }` and the header `X-Retry-After`: its limiter answers before any hook, so it
can't be given a `code`. The request log has its warning line (with the `ip`), and the Insights
numbers count it like every 429. A body over 100 kB gets ours, `413 PAYLOAD_TOO_LARGE` in the standard
shape (it is refused before better-auth). Ours, from the hook in `src/auth/auth.ts`:

| Status | Code                      | When                                                                                                                                                                                                                                |
| ------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `PASSWORD_TOO_LONG`       | A password over 72 bytes (bcrypt would ignore the rest): sign-up, sign-in, change, reset or verify password (`password`, `newPassword`, `currentPassword`)                                                                          |
| 400    | `VALIDATION_ERROR`        | Sign-up breaks a sign-up rule (`auth.validators.ts`) or uses a reserved username, or a Resend whose `type` isn't `email-verification` (#18); `message` is the first problem, `details` lists each one as `{ path, message }` (#172) |
| 403    | `EMAIL_NOT_VERIFIED`      | Sign-in with the right password before the email is verified (#18); `details: { email }`; a new code was sent. better-auth's code, our `details`                                                                                    |
| 403    | `ADMIN_CANNOT_BE_DELETED` | `POST /api/auth/delete-user` by an admin account (#17)                                                                                                                                                                              |
| 409    | `GAME_IN_PROGRESS`        | `POST /api/auth/delete-user` while the player has a game, waiting or being played (#17); `details: { gameId, status }`, as on our routes                                                                                            |

better-auth's own log lines go to the `auth` service; their extra arguments are laid out as
top-level fields (`src/auth/log-context.ts`) so the usual redaction applies.

WebSocket errors use the same codes where they mean the same thing (`GAME_NOT_FOUND`,
`INTERNAL_ERROR`), plus `INVALID_MESSAGE`, `RATE_LIMITED`,
`GAME_NOT_ACTIVE`, `GAME_OVER`, `NOT_YOUR_TURN`, `ILLEGAL_MOVE`, `DRAW_TOO_EARLY`,
`DRAW_ALREADY_OFFERED` and `NO_DRAW_OFFER` (the rematch codes went with the rematch, #177;
`GAME_OVER` is only for an action that arrives just after a deadline passed, before the game's
timer ended it), `NO_DRAW_IN_BOT_GAME` (409, a draw message in a bot game, #185), and for takebacks (#94): `NOT_A_BOT_GAME` (409, a game between people),
`TAKEBACK_NOT_AVAILABLE` (409, no move of the player's to take back) and `TAKEBACK_TOO_SOON` (429,
one a second), and for hints (#142): `HINT_LIMIT_REACHED` (409, all 3 used) and
`HINT_NOT_AVAILABLE` (409, with `details: { retryable }`: not the player's move, one already
searching, the position changed, or the engine was busy, failed or is off). A WebSocket `error`
carries `details` when the error has them. See [WebSocket](websocket.md) for those and the close
codes.

Hint logs (`service: bot-hints`, #142): `hint served` (info: `gameId`, `ply`, `hintsUsed`,
`searchMs`, `waitedMs`), `hint dropped: the game moved on` (info) and `hint failed` (warn:
`code`, `message`). No counters are kept: these logs are the record (#234).

A session that ends never closes an open connection (GitHub issue #220). Opening a game again
(another device or tab) takes it over: the older connection closes with `4410`
(`GAME_OPENED_ELSEWHERE` in `protocol.ts`) and an `info` log `websocket closed: game opened on
another device` (with `newConn`, the connection that took over). Connecting with a session
ended by a sign-in elsewhere closes with `4409` (`Signed in on another device`), with no log.

Deleting an account (#17): auth's `account deleted` with the user id and `saved games detached
from a deleted account` with `renamed` and `deleted` counts, service `account-deletion`; if that
fails, the `error` `saved games not detached from a deleted account` with the user id and the
game ids, `botGameIds`, `whiteGameIds`, `blackGameIds`, to fix by hand. Game saves (#17):
`saving game without a deleted player's account` (`side`) or `game not saved: the player's
account was deleted` (a game against the computer), both `info`. `websocket session check
failed` is an `error` when the check on connect fails (the connection closes with `1011`, the
server goes on).

## Logs

- Each request produces **one** log line: method, URL, status, client IP, duration, request ID,
  and the error `code` if there was one. The IP is the client's also behind nginx
  (`TRUST_PROXY_HOPS`, GitHub issue #6); WebSocket log lines carry the same `ip`, with `conn`
  and `gameId`. (IP addresses can count as personal data, e.g. under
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
  - `bot ran out of time` (`warn`: the player won on time; `moves`, and `searchRunning`: whether
    the engine was still thinking; the earlier moves' timings are in `bot move searched`). Many of these
    mean the engine pool is too small for the load.
  - `bot move searched` (`info`, one per bot move, #95): `gameId`, `botLevel` (null for a
    custom Elo), `elo`, `characterId`, `queueWaitMs`, `searchMs`, `depth`, `nodes` (null when the
    engine doesn't say). Never the position or the moves.
  - `bot move waited long for an engine` (`warn`, #95): a queue wait over 1 s
    (`SLOW_QUEUE_WAIT_MS`), with `queueWaitMs` and `queued`. Many of these: raise
    `BOT_ENGINE_POOL_SIZE` or lower `MAX_BOT_GAMES` (docs/bot-capacity.md).
  - `bot move dropped: the game moved on` (`info`: a late answer, never applied).
  - Service `games`: `bot game created` (with `botColor`, `botLevel`, `elo`, `characterId`), and `bot game aborted: no opening move` (`info`),
    `bot game refused: server busy` (`warn`, with the bot and live game counts and limits).
  - Service `engine`: `engine process replaced` (`warn`, with `reason` and `restartsLastMinute`)
    and `engine unavailable: too many restarts in a minute` (`error`).
  - An aborted bot game: `bot engine failed again: game aborted` (`error`, above) when the engine
    failed; `bot game aborted: no opening move` stays `info` (the player didn't move, not a fault).
    Both are counted on `/admin/live` (`bots.last24h.aborted`, from the saved games; these logs
    say which cause, #234).
  - Service `bots` (#62): `bot games unavailable: the engine cannot run` (`warn`, with the
    reason); service `server`: `bot games are on but the engine did not start` (`error`, at
    startup).
- A game needs one real player (#166): `a game without one real player was refused` (service
  `games`, `error`, with `gameId`: a game that would be computer against computer was stopped as
  it started, and removed; the request gets `500 INTERNAL_ERROR`), and `a game without one real
player was not saved` (service `game-records`, `error`, with `gameId`). Either one is a bug.
- Email (#134), service `email`: `sending email` and `email accepted by SES` (`info`, with
  `messageId`), `email not sent` (`error`, with SES's `reason`), `email result unknown: no answer from SES in
time` (`error`: it may have been sent) and `email not sent: AWS_* or
MAIL_FROM missing in .env` (`warn`). Each has the email's `type` and the `userId`, never the
  address, the subject or a link.
- Email verification (#18), service `server`: `new players cannot finish signing up: AWS_* or
MAIL_FROM missing in .env, so no verification code is sent` (`error`, at startup). When SES refuses a code,
  the `email` line above says why, and the player can use Resend.
- Use the logger in your own code: `logger.info('game started', { gameId })`. The request ID is
  added automatically.
- Secrets are hidden automatically: fields named `password`, `accessToken`,
  `refreshToken`, `authorization`, `cookie` or `params` are logged as `[redacted]`. This only works for
  top-level field names. To protect another name, add it to `SENSITIVE_KEYS` in
  [console-logger.ts](../src/lib/logger/console-logger.ts).

**Spectator log lines** (GitHub issue #201; service `websocket`, with the connection's
`gameId`, `userId` and `username`): `spectator connected` and `spectator left` (`info`),
`spectator took the seat` (`info`: a spectator joined and plays on the same connection),
`spectator refused: private game` (`info`) and `spectator refused: too many spectators` (`warn`,
with `limit`). `game created` and `bot game created` log `visibility`.
