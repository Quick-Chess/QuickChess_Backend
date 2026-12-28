# WebSocket protocol

[← Back to the README](../README.md)

Live updates use a WebSocket on the same port. **One connection = your seat in one game**
(GitHub issue #86): connect to **`ws://localhost:3000/ws/games/<gameId>`**. Every message is one
JSON object with a `type`.

1. Connect to `/ws/games/<gameId>`. The browser sends the session cookie with the connection
   request. The server checks the session, that the game exists, and your role in it, then sends
   `{ "type": "authenticated", "player" }` and, to one of the game's players, the current
   `game_state`, `presence` and `opponent_presence`, with no message from you. Anyone else
   gets an offer instead, and nothing of the game until they answer it:
   [Joining and watching](#joining-and-watching) (GitHub issue #222). Otherwise it closes the connection: `4401` (no
   session, or it expired or ended: sign in again), `4404` (no such game), `4403` (a private game
   that isn't yours, GitHub issue #201), `4431` (you have a game of your own and this isn't it:
   one game per player, #207) or `4430` (a public game with as many spectators as it takes). `authenticated` is always the first message; send nothing before it. Messages
   sent earlier are ignored, with no answer (GitHub issue #240): the page shows no board until
   then (frontend #141). They still count against the rate limit.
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
4. When the game leaves server memory, the server closes the connection with `4000`. A game
   leaves memory **once it is saved** (GitHub issues #177, #221): the last `game_state` (the
   result) comes first, to everyone; then the game is saved (one attempt); then the players get
   `game_saved` (whether it is in their past games); then the close. While it is saved the game
   stays, finished: actions get `GAME_OVER`, and a new connection gets the result. A waiting
   game leaves when it is cancelled or removed. A finished game is read only from the database
   from then on: open it from past games (`GET /me/past-games/<id>`); a new connection to it
   gets `4404`.
5. Nothing that happens to the session closes an open connection (GitHub issue #220): not
   running out, signing out, a sign-in on another device, a ban. It is checked again only on
   (re)connecting (see [Session expiry and sign-out](#session-expiry-and-sign-out)).
6. **One connection per user per game** (#220): opening the same game again (another device or
   tab) takes it over. The older connection closes with `4410` (`Game opened on another device`);
   the player never counts as away, so the opponent sees no change.

| Direction        | Message                                         | Meaning                                                                              |
| ---------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| browser → server | `{ type: "move", from, to, promotion? }`        | Play a move                                                                          |
| browser → server | `{ type: "resign" }`                            | Give up; the opponent wins                                                           |
| browser → server | `{ type: "offer_draw" }`                        | Offer a draw                                                                         |
| browser → server | `{ type: "accept_draw" }`                       | Accept the opponent's offer; the game is drawn                                       |
| browser → server | `{ type: "decline_draw" }`                      | Decline the opponent's offer                                                         |
| server → browser | `{ type: "authenticated", player }`             | Session and game accepted                                                            |
| server → browser | `{ type: "game_state", game, role, yourColor }` | Full current state; `role` `player` (your colour) or `spectator` (`yourColor: null`) |
| server → browser | `{ type: "opponent_presence", connected }`      | Players only: opponent has the game open (`true`) or not                             |
| server → browser | `{ type: "game_saved", saved }`                 | Players only (#221): after the result, whether the game was saved; then `4000`       |
| server → browser | `{ type: "presence", white, black }`            | To everyone, spectators too (#220): which players have the game open (a bot always)  |
| server → browser | `{ type: "spectators", count }`                 | How many watch the game (#201), to everyone each time it changes (#220)              |
| server → browser | `{ type: "error", code, message }`              | A message was refused; connection stays open                                         |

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
- `clock`, `firstMoveMsLeft`, `disconnectMsLeft`, `drawOffer` and `result`: see below.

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
- **No draw offers** (#185). `offer_draw`, `accept_draw` and `decline_draw` get the error
  `NO_DRAW_IN_BOT_GAME` and change nothing; `game.drawOffer` is always `null`. Automatic draws
  (stalemate, threefold repetition, the 50-move rule, insufficient material, a flag against a
  lone king) end bot games as usual. The bot never offers a draw and never resigns.
- **Takebacks** (#94): send `{ "type": "takeback" }`.
  - On your turn it takes back the bot's last move and yours before it (2 moves); while the bot
    is thinking, it takes back your last move (1 move) and the bot's search is dropped.
  - Clocks aren't restored: time spent stays spent, and the clock of the side to move runs.
    Taking back White's opening move goes back to the start: no clock runs and White has a new
    60 s for the first move.
  - `game.takebacks` goes up and `game.assisted` becomes `true`: the
    game is saved (with the final line only) and replayable, but not counted in the stats.
  - Errors: `TAKEBACK_NOT_AVAILABLE` (none of your moves to take back, e.g. the bot is White
    and has played only its first move), `NOT_A_BOT_GAME` (a game between people),
    `GAME_OVER` (a deadline just passed), and `TAKEBACK_TOO_SOON` (one takeback a second).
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
    `details.retryable`, `NOT_A_BOT_GAME` (a game between people) and `GAME_OVER` (a deadline
    just passed).
    `HINT_NOT_AVAILABLE` has `retryable: false` when it's not your move or the engine is switched
    off. It has `retryable: true` when a hint is already being worked out, the position changed,
    or the engine was busy or failed: ask again.
- **The end** is like any game's: the last `game_state`, then the close with `4000`. "Play
  again" creates a new bot game.

## Game endings

When a game ends, both players receive a `game_state` with `status: "finished"` and
`result: { winner, reason }`. `winner` is `"white"`, `"black"`, or `null` (a draw; `reason` says
which). Spectators get it too. The game is then saved, one attempt, and the players get
`{ type: "game_saved", saved }` (GitHub issue #221): `true` when it is in past games
(`GET /me/past-games/<id>`), `false` when the save failed. Then the connection closes with
`4000` and the game has left server memory (#177). There is no rematch.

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
last connection closes and `connected: true` when they are back, and everyone in the game,
spectators too, receives `{ type: "presence", white, black }` (#220). (Opening the game again
in another tab or device takes it over and changes nothing for the others.) On connecting, the
server also says who is connected right now.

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

| Code                   | When                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------- |
| `INVALID_MESSAGE`      | Not JSON, unknown `type`, or bad fields (e.g. `from: "z9"`)                         |
| `RATE_LIMITED`         | Too many messages: this one (and more) was ignored. See limits below                |
| `GAME_NOT_ACTIVE`      | Action sent before the opponent joined                                              |
| `GAME_OVER`            | A deadline passed (e.g. your own time ran out) just before the action               |
| `GAME_NOT_FOUND`       | The game already left memory (an action in the moment before the close)             |
| `NOT_YOUR_TURN`        | Move sent on the opponent's turn                                                    |
| `ILLEGAL_MOVE`         | The rules don't allow it, or a promotion piece is missing (see message)             |
| `DRAW_TOO_EARLY`       | `offer_draw` before the first move of the game                                      |
| `DRAW_ALREADY_OFFERED` | `offer_draw` while your previous offer is still open                                |
| `NO_DRAW_OFFER`        | `accept_draw` / `decline_draw` with no open offer from the opponent                 |
| `NO_DRAW_IN_BOT_GAME`  | `offer_draw` / `accept_draw` / `decline_draw` in a game against the computer (#185) |
| `INTERNAL_ERROR`       | A bug on the server                                                                 |

**Close codes** (the connection is closed; the browser sees them in its `close` event):

| Code   | Reason                                                                                                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `4000` | The game ended or was removed (after its last `game_state`): don't reconnect to it                                                                                                                |
| `4001` | A Play search found no opponent within `PLAY_SEARCH_TIMEOUT_MS` (#242), reason "No opponent found": don't reconnect; press Play again                                                             |
| `4401` | No session cookie, or its session is unknown, expired or ended: sign in again                                                                                                                     |
| `4403` | A private game that isn't yours (#201): nobody may watch it. Don't retry                                                                                                                          |
| `4404` | No such game (never existed, removed, or finished: see past games): don't retry                                                                                                                   |
| `4409` | Connecting with a session that a sign-in on another device ended (`Signed in on another device`): sign in again. Never sent to an open connection (#220)                                          |
| `4410` | The same user opened this game again, on another device or tab (#220): that one has it now. Don't reconnect, or the two would keep taking it from each other                                      |
| `4429` | Too many messages, or too many connections: don't retry                                                                                                                                           |
| `4430` | A public game already has `MAX_SPECTATORS_PER_GAME` spectators (#201): try again later                                                                                                            |
| `4431` | You have a game of your own, so you may not watch this one (#175, #207): go to yours (`GET /me/game`), don't retry. Also sent to your spectator connections when you create, join or start a game |
| `1001` | Server shutting down (reconnect when it is back)                                                                                                                                                  |
| `1011` | The server couldn't check the session (e.g. database unreachable): reconnect a moment later                                                                                                       |

A connection request is refused before any connection is opened with HTTP `403` when the page's
origin isn't allowed (see CSRF protection above), and with HTTP `404` when the URL isn't
`/ws/games/<well-formed game id>` (e.g. the old `/ws`). Whether the game exists is checked only
after the session (`4404`), so an anonymous request can't probe for game ids. A signed-in user
who isn't in a private game gets `4403` (GitHub issue #201; before it, #188's `4404`).

The server pings every connection every 10 seconds and drops connections that stop answering
(closed laptop, lost Wi-Fi). Messages over 16 KB close the connection.

**Limits** (GitHub issue #1; optional `.env` values, defaults shown). Normal play stays far
below them.

- **Messages per connection:** a burst of `WS_MESSAGE_BURST` (20), then `WS_MESSAGES_PER_SECOND`
  (10). Any message counts, even an invalid one or one sent before `authenticated`. A message
  over the limit is ignored, and the server answers `RATE_LIMITED`, at most once a second.
  `WS_STRIKES_BEFORE_CLOSE` (3) such answers within one minute close the connection with `4429`.
- **Connections per player:** at most `WS_MAX_CONNECTIONS_PER_PLAYER` (10) open at once (one per
  game tab, spectating included). One more is closed with `4429` right after the session check.
  Closing a tab frees its place.
- **Spectators per game:** at most `MAX_SPECTATORS_PER_GAME` (50) people watch one game, each
  counted once however many tabs they have. One more is closed with `4430`; a watcher's next tab
  and the players are never refused.
- **Not while you have a game** (one game per player, #175, #207): someone with a game of their
  own, waiting or being played, is closed with `4431` at anyone else's game. Watching, then
  creating, joining or starting a game against the computer closes their spectator connections
  to other games with `4431` (the count drops). Taking the empty seat of the game they watch
  keeps that connection: they play on it.
- **Per IP:** not yet. The real client IP is known since GitHub issue #6 (`TRUST_PROXY_HOPS`,
  `lib/client-ip.ts`; it is in every WebSocket log line), so a per-IP limit can be added later.

## Joining and watching

GitHub issue #222. **The second player joins over this connection**: there is no
`POST /games/:id/join` any more. Opening a game's link seats nobody: someone who isn't one of its
players is a **visitor** and gets an offer, then answers it.

| The game                                | The offer                                         | The answer                                                                                                                                                                                                       |
| --------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| waiting, private                        | `{ "type": "seat_available", "canWatch": false }` | `{ "type": "join" }`: the seat; the game starts and everyone gets its `game_state` (this connection with `role: "player"` and its colour)                                                                        |
| waiting, public                         | `{ "type": "seat_available", "canWatch": true }`  | `join`, or `{ "type": "watch" }`: a spectator ([below](#spectators)), who can't take the seat later (#243). The app offers a link or code visitor only the seat; the Spectate list's button sends `watch` (#247) |
| being played (or just finished), public | `{ "type": "seat_taken" }`                        | `watch`                                                                                                                                                                                                          |
| being played, private                   | none: closed with `4403`                          |                                                                                                                                                                                                                  |

- **While deciding** a visitor gets nothing of the game (no state, presence or count) and isn't
  counted. A game action answers `error` `NOT_A_PLAYER`; the offer stands.
- **Someone else takes the seat first** (two press Join at once, or one joins while the other
  looks): a public game's visitor gets `seat_taken` and may watch; a private game's gets
  `error` `GAME_FULL` ("Someone just took the seat"), then the close `4403`. A `join` that
  arrives after that answers `error` `GAME_FULL`.
- **Refused:** `watch` on a private game answers `error` `GAME_PRIVATE` (the connection stays);
  a public game with as many spectators as it takes closes it with `4430`. A visitor who starts
  a game of their own meanwhile is closed with `4431`.
- **The creator cancels** while a visitor decides: the visitor is closed with `4000`.

## Spectators

GitHub issue #201. A **public** game (`visibility: "public"`, chosen at creation; the app calls it
**Spectators On**, and `private` **Spectators Off**, #247) may be watched
live by anyone signed in, on the **same connection** as players use: `/ws/games/<gameId>`. There
is one connection per user per game, with one role.

- **What a spectator gets:** after their `watch` (#222; a takeover of their own watching needs none), `game_state` with `role: "spectator"` and
  `yourColor: null`, then every change, like the players: moves, clocks, draw offers,
  takebacks, the result, and `presence` (both players, #220). A player's absence is also
  `game.disconnectMsLeft`; spectators get no `opponent_presence` (they have no opponent). **Never a hint answer**: `hint` goes only to the player's connection
  that asked.
- **What a spectator can't do:** any action (`move`, `resign`, draw offers, `takeback`,
  `request_hint`) answers `error` `NOT_A_PLAYER`; the connection stays open.
- **No taking the seat** (#243): watching is its own path (the Spectate list, `GET /games/spectate`).
  A spectator of a waiting public game who sends `{ "type": "join" }` gets `error` `NOT_A_PLAYER`
  ("spectators can’t take the seat") and keeps watching; the seat is for someone who opens the
  link to play. When they join, the spectator watches the game start. (Before #243 a spectator
  could take the seat on the same connection.)
- **The count:** `game.spectators` in every state, and `{ type: "spectators", count }` to
  everyone in the game each time it changes (#220: no pacing; at most MAX_SPECTATORS_PER_GAME
  arrivals). Players see the number, never who. The server keeps who on the game itself
  (`game.spectators`, each user once), never sent.
- **One connection per spectator:** opening the game again takes it over (`4410` to the old
  one); the count doesn't change.
- **Watching changes nothing for the players:** no presence message, no deadline.
- **The end:** spectators get the last `game_state` (the result), then `4000`, like the players
  (no `game_saved`: they have no past game to look in).
  A waiting game that is cancelled closes them with `4000` too.
- **Private games:** `4403` to anyone but their players.

## Session expiry and sign-out

The session is better-auth's (GitHub issue #131): the cookie `qc.session_token`, 7 days, renewed
by use over HTTP. It is read from the database when the connection opens (never from the
5-minute cookie cache, so a session that just ended elsewhere is refused; if the database can't
be reached, the connection closes with `1011` and the page tries again). A WebSocket read never
renews the session: a socket can't deliver the renewed cookie. While the connection stays open,
**nothing that happens to the session closes it** (GitHub issue #220; before, a sign-out, a
sign-in elsewhere and a ban closed it at once with `4409`). The player may always finish the game:

- **Running out of time, signing out (on this device or everywhere), an admin ending the
  sessions, an admin's ban**: the open connection stays and plays on. Its next HTTP call finds
  no session (`401`), and a reconnect is refused (`4401`). A banned player whose page reconnects
  can't come back, and loses by the disconnect rule.
- **Signed in on another device** (one device per account, PR #163): the old device's session
  ends, but its open connection stays until the new device opens the game: that one takes it
  over and the old one closes with `4410` (`Game opened on another device`). If the old device
  reconnects, it gets `4409` (`Signed in on another device`), not `4401`, so the page can say why.
- **Deleting the account** needs WebSocket clearance (GitHub issue #216): it is refused
  (`409 CONNECTED_TO_GAME`) while the user has any connection open, playing or watching, so no
  connection ever outlives its account.

After a `4409` the page shows its sign-in at once and doesn't reconnect: the session is gone
(frontend #123). After a `4410` it says the game is open on another device and doesn't reconnect. Messages are not checked one by one any more: there is no `TOKEN_EXPIRED` error message.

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
browser), sign in with another account the same way, open a WebSocket to that game id and send
`{ "type": "join" }` after its `seat_available`: the first window logs a new `game_state` with
`status: "active"`. Then play from the first
window (it is white):

```js
ws.send(JSON.stringify({ type: 'move', from: 'e2', to: 'e4' }));
```

## Play: a search for an opponent (GitHub issue #242)

`POST /games/play` answers with a game: active (you were matched) or waiting (a search;
[api.md](api.md), **Play**). Open its WebSocket as for any game you play.

- **While searching** you get `game_state` with `status: "waiting"`, `matchmaking: true` and
  `searchMsLeft` (count it down), then `presence` as usual. Nobody else can connect to a search:
  `4404` to anyone but you.
- **Matched:** `game_state` with `status: "active"` (`searchMsLeft: null`), and the game goes on
  like any other; White has the usual time for the opening move.
- **No one in time:** the connection closes with `4001` "No opponent found"; the search is gone.
- **You leave** (the page closes, the connection drops): the search is removed at once; reconnecting
  gets `4404`. Press Play again.
