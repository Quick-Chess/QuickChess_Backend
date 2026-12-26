/**
 * The WebSocket message protocol: every message is one JSON object with a `type`.
 *
 * One connection = one user in one game, as a **player** (their seat, GitHub issue #86) or, in a
 * public game, a **spectator** (GitHub issue #201). There is one kind of connection: the browser
 * connects to /ws/games/<gameId>, and who is connecting comes from the session cookie sent with
 * the connection request. No message is needed to start: once the server has checked the session
 * and the game, it sends 'authenticated', 'game_state' (with `role`) and, to a player,
 * 'opponent_presence'. Wait for 'authenticated' before sending anything.
 *
 * A spectator sees everything players see in 'game_state' (a player's absence is its
 * `disconnectMsLeft`), never a hint answer, and may send no game action (each gets an 'error'
 * NOT_A_PLAYER; the connection stays open). A spectator who takes the empty seat of a waiting
 * public game (POST /games/:id/join) keeps this connection: the next 'game_state' has
 * `role: 'player'` and their colour, and their actions are accepted from then on.
 *
 * Browser → server (validated with zod, like HTTP request bodies). Every action is on the game
 * the connection was opened for:
 *   { type: 'move', from, to, promotion? }
 *                                    play a move, e.g. from 'e2' to 'e4'; promotion
 *                                    ('q','r','b','n') only when a pawn reaches the last rank.
 *                                    On success both players receive the new 'game_state'.
 *   { type: 'resign' }               give up; the opponent wins
 *   { type: 'offer_draw' }           offer a draw (open until answered or the next move)
 *   { type: 'accept_draw' }          accept the opponent's draw offer
 *   { type: 'decline_draw' }         decline the opponent's draw offer
 *   { type: 'takeback' }             bot games only (#94): on your turn, take back the bot's last
 *                                    move and yours before it; while the bot thinks, take back
 *                                    your last move. Clocks aren't restored.
 *   { type: 'request_hint' }         bot games only (#142): on your turn, the engine's best move
 *                                    for you, answered with 'hint' to this connection. 3 per
 *                                    game; any use marks the game Assisted (not counted).
 *
 * Leaving the game page during an active game (closing it, switching to another tab or app)
 * closes the connection; being away for 1 minute loses (see DISCONNECT_TIMEOUT_MS). Before
 * anyone joins, the creator being away for 1 minute removes the game (CREATOR_AWAY_TIMEOUT_MS).
 *
 * Server → browser:
 *   { type: 'authenticated', player }          the session and the game were accepted
 *   { type: 'game_state', game, role, yourColor }
 *                                              the full current state of the game; game.clock
 *                                              is the time left at the moment of sending.
 *                                              role 'player' with your colour, or 'spectator'
 *                                              with yourColor null (#201)
 *   { type: 'opponent_presence', connected }   players only: whether the opponent has the game
 *                                              open; sent when you connect and whenever it changes
 *   { type: 'spectators', count }              how many are watching (#201), to everyone in the
 *                                              game when it changes, at most every 2 seconds; the
 *                                              count is also in every game_state (game.spectators)
 *   { type: 'hint', from, to, promotion?, hintsLeft }
 *                                              your hint (#142), after the 'game_state' with
 *                                              the new count; only to the connection that asked
 *   { type: 'error', code, message, details? } something you sent was refused
 *
 * A connection that can't be used closes with a code from CLOSE_CODES instead of an 'error'
 * message: a bad session, a game that doesn't exist, a seat that isn't yours. When the game leaves
 * server memory (it ended, or a waiting game was cancelled or removed) the connection is closed
 * with GAME_ENDED, after the last 'game_state' (GitHub issue #177: a finished game is read only
 * from the database, so a new connection to it gets GAME_NOT_FOUND).
 *
 * The session is checked when the connection opens (GitHub issues #2, #131). While its game is
 * waiting or in play only a sign-out closes it: "Log out" on that device, or a sign-in on another
 * device (one device per account), at once, with SESSION_ENDED and the reason "Signed out" or
 * "Signed in on another device". A session that runs out during the game doesn't close the
 * connection: it closes with GAME_ENDED when the game ends.
 *
 * Limits (GitHub issue #1; values in .env): messages per connection (over it: the message is
 * ignored and an error RATE_LIMITED is sent, at most once a second; repeated → closed with 4429)
 * and open connections per player (one more → closed with 4429).
 */
import { z } from 'zod';
import type { Color, GameView, PlayerView, PromotionPiece } from '../game/types.js';

/** A square name: file a–h, rank 1–8, e.g. "e4". */
const square = z.string().regex(/^[a-h][1-8]$/, 'Must be a square like "e4"');

export const clientMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('move'),
    from: square,
    to: square,
    promotion: z.enum(['q', 'r', 'b', 'n'], { error: 'Must be "q", "r", "b" or "n"' }).optional(),
  }),
  z.object({ type: z.literal('resign') }),
  z.object({ type: z.literal('offer_draw') }),
  z.object({ type: z.literal('accept_draw') }),
  z.object({ type: z.literal('decline_draw') }),
  z.object({ type: z.literal('takeback') }),
  z.object({ type: z.literal('request_hint') }),
]);

export type ClientMessage = z.infer<typeof clientMessage>;

export type ServerMessage =
  | { type: 'authenticated'; player: PlayerView }
  | { type: 'game_state'; game: GameView; role: 'player'; yourColor: Color }
  | { type: 'game_state'; game: GameView; role: 'spectator'; yourColor: null }
  | { type: 'opponent_presence'; connected: boolean }
  | { type: 'spectators'; count: number }
  | { type: 'hint'; from: string; to: string; promotion?: PromotionPiece; hintsLeft: number }
  | { type: 'error'; code: string; message: string; details?: unknown };

/**
 * WebSocket close codes. 4000–4999 are free for applications to use.
 * The browser sees them in the `close` event (`event.code`, `event.reason`).
 */
export const CLOSE_CODES = {
  /** Server is stopping (standard code: "going away"). */
  SERVER_SHUTDOWN: 1001,
  /**
   * The server couldn't check the session (e.g. the database can't be reached) (standard code:
   * "internal error"). Reconnect a moment later. (PR #163 review)
   */
  SERVER_ERROR: 1011,
  /**
   * The game left server memory: it ended (GitHub issue #177), or a waiting game was cancelled
   * or removed. Sent after the last 'game_state'. Don't reconnect to this game: a finished one
   * is in past games.
   */
  GAME_ENDED: 4000,
  /** No session cookie, or its session is unknown, expired or ended: sign in again. */
  AUTH_FAILED: 4401,
  /**
   * A private game, to someone who isn't one of its players (GitHub issue #201): nobody may watch
   * it. Don't reconnect.
   */
  GAME_PRIVATE: 4403,
  /**
   * No such game in server memory (never existed, finished, or removed). Don't reconnect. A
   * finished game is read from the database (past games). (A private game that does exist closes
   * a non-player with GAME_PRIVATE, GitHub issue #201.)
   */
  GAME_NOT_FOUND: 4404,
  /**
   * The session this connection was opened with ended while connected (GitHub issues #2, #131,
   * #133), at once; the reason says how: "Signed out", "Signed in on another device", "Account
   * suspended" or "Session ended" (by an admin). A session that only runs out never closes a game
   * connection (#177). Sign in again; don't reconnect: the session is gone.
   */
  SESSION_ENDED: 4409,
  /**
   * The app is older than the minimum version (GitHub issue #100): update it. Don't reconnect.
   * The reason is the minimum version, e.g. "1.4.0".
   */
  UPGRADE_REQUIRED: 4426,
  /**
   * Too many messages (RATE_LIMITED warnings ignored), or this player already has
   * WS_MAX_CONNECTIONS_PER_PLAYER connections open. Don't reconnect automatically.
   */
  TOO_MANY_REQUESTS: 4429,
  /**
   * A public game already has MAX_SPECTATORS_PER_GAME people watching (GitHub issue #201). Don't
   * reconnect automatically; try again later.
   */
  SPECTATORS_FULL: 4430,
  /**
   * One game per player (GitHub issue #175): this user has a game of their own, waiting or being
   * played, so they may not watch another. Sent when they connect to someone else's game, and to
   * their spectator connections when they create or join a game. Don't reconnect: the app leads
   * them to their game (GET /me/game).
   */
  PLAYING_ANOTHER_GAME: 4431,
} as const;
