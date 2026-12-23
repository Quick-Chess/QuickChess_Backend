# WebSocket protocol

[← Back to the README](../README.md)

Live updates use a WebSocket on the same port. **One connection = your seat in one game**
(GitHub issue #86): connect to **`ws://localhost:3000/ws/games/<gameId>`**. Every message is one
JSON object with a `type`.

1. Connect to `/ws/games/<gameId>`. The browser sends the session cookie with the connection
   request. The server checks the session, that the game exists, and that you play in it, then
   sends `{ "type": "authenticated", "player" }`, the current `game_state` and
   `opponent_presence`, with no message from you. Otherwise it closes the connection: `4401` (no
   session, or it expired or ended: sign in again), `4404` (no such game), `4403` (not your
   game). Wait for `authenticated` before sending anything. (Messages sent earlier, up to 10,
   are held while the session is checked and handled in order after the state; if the
   connection is refused they are dropped. Older pages send a move right after a reload, #131.)
   **The Android app** connects like the website, with its cookie
   ([api.md](api.md#the-android-app)). Its version comes from the upgrade request's User-Agent
   (`QuickChessAndroid/<version>`, #145): an app older than `MIN_ANDROID_VERSION` is closed with
   **`4426`** (reason: the minimum version; update the app, don't reconnect; GitHub issue #100).
2. From then on the server pushes `game_state` whenever the game changes (the opponent joined, a
   move was played, a draw was offered, the game ended), and `opponent_presence` when the
   opponent connects or disconnects.
3. Play with `{ "type": "move", "from": "e2", "to": "e4" }`: every action is on the connection's
   game, so messages carry no game id. A pawn reaching the last rank also needs
   `"promotion": "q"` (or `"r"`, `"b"`, `"n"`).
4. When the game leaves server memory (rematch window over, rematch started, cancelled, removed),
   the server sends the last `game_state`, then closes the connection with `4000`. After a
   rematch, connect to `game.rematch.nextGameId`.
5. When the session ends (signed out on this device, or expired), the server closes the
   connection with `4409` (see [Session expiry and sign-out](#session-expiry-and-sign-out)).

| Direction        | Message                                    | Meaning                                        |
| ---------------- | ------------------------------------------ | ---------------------------------------------- |
| browser → server | `{ type: "move", from, to, promotion? }`   | Play a move                                    |
| browser → server | `{ type: "resign" }`                       | Give up; the opponent wins                     |
| browser → server | `{ type: "offer_draw" }`                   | Offer a draw                                   |
| browser → server | `{ type: "accept_draw" }`                  | Accept the opponent's offer; the game is drawn |
| browser → server | `{ type: "decline_draw" }`                 | Decline the opponent's offer                   |
| browser → server | `{ type: "offer_rematch" }`                | After the end: offer another game              |
| browser → server | `{ type: "accept_rematch" }`               | Accept: a new game starts, colors swapped      |
| browser → server | `{ type: "decline_rematch" }`              | Decline the rematch                            |
| server → browser | `{ type: "authenticated", player }`        | Session and seat accepted                      |
| server → browser | `{ type: "game_state", game, yourColor }`  | Full current state of your game                |
| server → browser | `{ type: "opponent_presence", connected }` | Opponent has the game open (`true`) or not     |
| server → browser | `{ type: "error", code, message }`         | A message was refused; connection stays open   |

**Moves.** The server is the only judge: it checks, in order, that the game has started, that it
is your turn, and that the chess rules allow the move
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

## Bot games

GitHub issues #60 to #62. A game against the computer is started with `POST /games/bot` (see
[api.md](api.md#games-against-the-computer)) and is `active` at once; `game.bot` is set. Then:

- The bot's moves arrive as ordinary `game_state` messages, at the earliest 400 ms after your
  move. If the bot plays White, it makes the first move.
- **Its clock** runs like a person's, from your move until its move is played (waiting for a free
  engine counts too). It thinks for at most its level's time, never more than time left / 30
  (plus 80 % of the increment), and never less than 50 ms. Short of time, it skips the 400 ms
  pace. If it still runs out of time (an overloaded server), you win on time (`timeout`).
- **Presence.** `opponent_presence` always says `connected: true`, and the bot never gets a
  reconnect countdown. Your own away limit is **5 minutes** instead of 1
  (`BOT_ABANDON_TIMEOUT_MS`; `game.disconnectMsLeft` counts it down). Your clock keeps running
  meanwhile; not back in time, you lose (`disconnected`).
- **Opening move.** If you play White and don't move within 60 seconds, the game ends
  `aborted` (no winner, not counted) instead of `no_first_move`. The same if the bot plays White
  and never manages to move.
- **When the computer fails.** A crash, a hang, a busy engine or a wrong answer is retried once
  (the bot's clock keeps running). If the retry fails too, the game ends `aborted`, with
  `result.abortedBecause: "engine_failure"`: show "The computer had a problem; this game won't
  count". `result.abortedBecause` is `"no_first_move"` for the opening-move case; it is only in
  live games (past games show `aborted` alone).
- **Draw offers.** `offer_draw` works as with a person; the bot's answer (`accept_draw` or
  `decline_draw` on its side) arrives as a normal `game_state`, usually within 1 second and
  always within about 2. It accepts only when it isn't better (its evaluation at most +0.3
  pawns) and each side has at most 13 points of pieces left (queen 9, rook 5, bishop or knight 3;
  pawns not counted). Another offer within 5 moves of a declined one is declined at once. On its
  own turn the bot answers your offer before it moves. It never offers a draw and never resigns.
- **Takebacks** (#94): send `{ "type": "takeback" }`.
  - On your turn it takes back the bot's last move and yours before it (2 moves); while the bot
    is thinking, it takes back your last move (1 move) and the bot's search is dropped.
  - Clocks aren't restored: time spent stays spent, and the clock of the side to move runs.
    Taking back White's opening move goes back to the start: no clock runs and White has a new
    60 s for the first move.
  - An open draw offer ends. `game.takebacks` goes up and `game.assisted` becomes `true`: the
    game is saved (with the final line only) and replayable, but not counted in the stats.
  - Errors: `TAKEBACK_NOT_AVAILABLE` (none of your moves to take back, e.g. the bot is White
    and has played only its first move), `NOT_A_BOT_GAME` (a game between people),
    `GAME_OVER`, and `TAKEBACK_TOO_SOON` (one takeback a second).
- **Hints** (#142): send `{ "type": "request_hint" }` on your turn.
  - The server's engine searches your best move at full strength for `BOT_HINT_MOVETIME_MS`
    (300 ms by default). Your clock keeps running meanwhile: it's your thinking time. A bot move
    waiting for the engine always goes first, so a hint can take a little longer on a busy
    server.
  - The answer comes in two messages. First a `game_state` (to every tab) with `game.hintsUsed`
    up by one, `game.hintsLeft` down by one and `game.assisted: true`. Then, to the connection
    that asked only, `{ "type": "hint", "from": "g1", "to": "f3", "promotion"?: "q",
"hintsLeft": 2 }`. Show it (an arrow, say); it's a suggestion, not a move.
  - **3 per game** (`GET /bots` → `hintsPerGame`). Any hint makes the game Assisted, like a
    takeback: saved and replayable, but not counted in the stats. A past game lists the plies the
    hints were shown at (`hintPlies`).
  - A hint is counted only when it's shown. If you move, take back, or the game ends before the
    engine answers, the search stops and you get `HINT_NOT_AVAILABLE` (retryable): nothing is
    used up.
  - Errors: `HINT_LIMIT_REACHED` (all 3 used), `HINT_NOT_AVAILABLE` with
    `details.retryable`, `NOT_A_BOT_GAME` (a game between people) and `GAME_OVER`.
    `HINT_NOT_AVAILABLE` has `retryable: false` when it's not your move or the engine is switched
    off. It has `retryable: true` when a hint is already being worked out, the position changed,
    or the engine was busy or failed: ask again.
- **No rematch.** `offer_rematch`, `accept_rematch` and `decline_rematch` get
  `NOT_ALLOWED_IN_BOT_GAME` ("Play again" creates a new bot game). When the game ends, the last
  `game_state` is followed straight away by the close with `4000`.

## Game endings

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
| `disconnected`          | the other side | A player had no connection to the game for 1 minute (bot games: 5)      |
| `aborted`               | `null`         | Bot games only: no opening move, or the computer failed (not counted)   |

Automatic draws end the game at once; nobody has to claim them.

**Draw offers.** `offer_draw` sets `game.drawOffer` to your color and both players get the new
`game_state`. Only after the first move of the game (`DRAW_TOO_EARLY` before). The offer stays
open until the opponent sends `accept_draw` or `decline_draw`, or until **the next move by
either player**: the opponent moving declines it, your own move withdraws it. If the opponent
already offered, sending `offer_draw` yourself accepts theirs.

**Rematch.** After the end, `offer_rematch` sets `game.rematch.offeredBy`. The opponent sends
`accept_rematch` (or `offer_rematch` too) and the server creates a new game with the same players
and colors swapped, already started; `game.rematch.nextGameId` in the finished game's last
`game_state` (with `closed: true`) tells both browsers its id, the finished game leaves memory
at once, and both connections to it are closed with `4000`; the browsers connect to the new id.
`decline_rematch` sets `game.rematch.declinedBy`. Without a rematch, the window lasts 1 minute,
or until either player leaves the game; then `game.rematch.closed` is `true`, the game leaves
memory, and the remaining connection is closed with `4000`.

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

**Reconnecting.** A page refresh or lost network is handled like a fresh start: connect to the
same `/ws/games/<gameId>`, and the browser receives the full current state (board, moves, clocks,
offers). **The clock keeps running while a player is away**; a player who never comes back loses
on time. The opponent receives `{ type: "opponent_presence", connected: false }` when a player's
last connection closes and `connected: true` when they are back. (A second tab of the same player
changes nothing.) On connecting, the server also says whether the opponent is connected right
now.

## Clocks

Each player has 10 minutes. **No clock runs before White's first move**; that move costs White no
time and starts Black's clock. From then on, each move stops the mover's clock and starts the
opponent's. (The opening-move rule and the disconnect rule catch absent players; see
[Game endings](websocket.md#game-endings).)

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
| `NOT_AUTHENTICATED`       | More than 10 messages sent before `authenticated` (the first 10 are held) |
| `RATE_LIMITED`            | Too many messages: this one (and more) was ignored. See limits below      |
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

| Code   | Reason                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------ |
| `4000` | The game left server memory (after its last `game_state`): don't reconnect to it                       |
| `4401` | No session cookie, or its session is unknown, expired or ended: sign in again                          |
| `4403` | The game exists, but you don't play in it: don't retry                                                 |
| `4404` | No such game (never existed, or already removed): don't retry                                          |
| `4409` | The connection's session ended while connected (signed out, expired, banned): check over HTTP, sign in |
| `4429` | Too many messages, or too many connections: don't retry                                                |
| `1001` | Server shutting down (reconnect when it is back)                                                       |
| `1011` | The server couldn't check the session (e.g. database unreachable): reconnect a moment later            |

A connection request is refused before any connection is opened with HTTP `403` when the page's
origin isn't allowed (see CSRF protection above), and with HTTP `404` when the URL isn't
`/ws/games/<well-formed game id>` (e.g. the old `/ws`). Whether the game exists is checked only
after the session (`4404`), so an anonymous request can't probe for game ids.

The server pings every connection every 10 seconds and drops connections that stop answering
(closed laptop, lost Wi-Fi). Messages over 16 KB close the connection.

**Limits** (GitHub issue #1; optional `.env` values, defaults shown). Normal play stays far
below them.

- **Messages per connection:** a burst of `WS_MESSAGE_BURST` (20), then `WS_MESSAGES_PER_SECOND`
  (10). Any message counts, even an invalid one or one sent before `authenticated`. A message
  over the limit is ignored, and the server answers `RATE_LIMITED`, at most once a second.
  `WS_STRIKES_BEFORE_CLOSE` (3) such answers within one minute close the connection with `4429`.
- **Connections per player:** at most `WS_MAX_CONNECTIONS_PER_PLAYER` (10) open at once (one per
  game tab). One more is closed with `4429` right after the session check. Closing a tab frees
  its place.
- **Per IP:** not yet. Behind nginx every connection looks like it comes from nginx itself, so
  this waits for the real client IP (GitHub issue #6).

## Session expiry and sign-out

The session is better-auth's (GitHub issue #131): the cookie `qc.session_token`, 7 days, renewed
by use over HTTP. It is read from the database when the connection opens (never from the
5-minute cookie cache, so a session that just ended elsewhere is refused; if the database can't
be reached, the connection closes with `1011` and the page tries again). A WebSocket read never
renews the session: a socket can't deliver the renewed cookie. The session is followed while the
connection stays open (GitHub issue #2):

- **Signed out** (`POST /auth/logout`, or better-auth's `sign-out`): the session is deleted,
  and better-auth's session hook closes its connections at once with `4409` (reason
  `Signed out`).
- **Signed in on another device** (one device per account, PR #163): a sign-in or sign-up ends
  the account's other sessions, and their connections close at once with `4409` (reason
  `Signed in on another device`), also mid-game. The page shows that and its sign-in; the new
  device opens the running game and plays on. If the old device reconnects, it gets the same
  close (not `4401`).
- **Banned** (GitHub issue #133): an admin's ban deletes the account's sessions, and their
  connections close at once with `4409` (reason `Account suspended`), also mid-game. The page
  shows that; signing in again answers `403 BANNED_USER` with the reason. A banned player in a
  game loses it by the 60-second disconnect rule. Any other ended session (an admin's "end
  sessions") closes with `Session ended`.
- **Only those end a connection whose game is waiting or in play:** after it opens, the session
  is not checked again until the game ends.
- **Expired:** when the session's end time passes, the heartbeat (every 10 seconds) reads the
  session again. Use renews it (the page's HTTP calls do), so it is usually still good: the
  connection simply continues. If it really ended, the connection closes with `4409` (reason
  `Session expired`).
- **A player in a game may finish it** (PR #163 review): while the connection's game is waiting
  or being played, running out of time doesn't close it (also not when an HTTP call finds the
  session gone meanwhile). When the game finishes, after its result, the session is read again
  and the connection closes with `4409` (`Session expired`) if it is gone. Signing out still
  closes it at once, and a new connection always needs a valid session (`4401`).

After a `4409` the page asks over HTTP whether it is still signed in; if not, it shows sign-in.
(Until frontend #123 it calls `POST /auth/refresh`, which always answers `401`: the same result.)
Messages are not checked one by one any more: there is no `TOKEN_EXPIRED` error message.

**Try it in a browser:** start the server, open `http://localhost:3000/health`, press F12 →
Console, and paste (with an account you signed up):

```js
await fetch('/api/auth/sign-in/username', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'alice', password: '…' }),
}); // sets the session cookie
const game = await (
  await fetch('/games', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ color: 'white' }),
  })
).json();
// The cookie goes with it; authenticated, game_state and opponent_presence arrive on their own.
const ws = new WebSocket(`ws://localhost:3000/ws/games/${game.gameId}`);
ws.onmessage = (e) => console.log('←', JSON.parse(e.data));
ws.onclose = (e) => console.log('closed', e.code, e.reason);
console.log('game id:', game.gameId);
```

Then, in a **private window or another browser** (the cookie is shared by all tabs of one
browser), join that game id with another account (sign in the same way, then `POST /games/<id>/join`):
the first window logs a new `game_state` with `status: "active"`. Then play from the first
window (it is white):

```js
ws.send(JSON.stringify({ type: 'move', from: 'e2', to: 'e4' }));
```
