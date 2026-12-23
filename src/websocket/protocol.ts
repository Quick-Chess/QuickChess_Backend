/**
 * The WebSocket message protocol: every message is one JSON object with a `type`.
 *
 * One connection = one player's seat in one game (GitHub issue #86). The browser connects to
 * /ws/games/<gameId>; who is connecting comes from the session cookie sent with the connection
 * request. No message is needed to start: once the server has checked the session and the seat,
 * it sends 'authenticated', 'game_state' and 'opponent_presence'. Wait for 'authenticated'
 * before sending anything.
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
 *   { type: 'offer_rematch' }        after the end: offer another game to the same opponent
 *   { type: 'accept_rematch' }       accept it: a new game starts (colors swapped);
 *                                    game.rematch.nextGameId tells both browsers its id, and
 *                                    they connect again to /ws/games/<nextGameId>
 *   { type: 'decline_rematch' }      decline it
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
 *   { type: 'authenticated', player }          the session and the seat were accepted
 *   { type: 'game_state', game, yourColor }    the full current state of your game; game.clock
 *                                              is the time left at the moment of sending
 *   { type: 'opponent_presence', connected }   whether the opponent has the game open; sent when
 *                                              you connect and whenever it changes
 *   { type: 'hint', from, to, promotion?, hintsLeft }
 *                                              your hint (#142), after the 'game_state' with
 *                                              the new count; only to the connection that asked
 *   { type: 'error', code, message, details? } something you sent was refused
 *
 * A connection that can't be used closes with a code from CLOSE_CODES instead of an 'error'
 * message: a bad session, a game that doesn't exist, a seat that isn't yours. When the game leaves
 * server memory (rematch window over, rematch started, cancelled, removed) the connection is
 * closed with GAME_ENDED, after the last 'game_state'.
 *
 * The session is checked when the connection opens (GitHub issues #2, #131). While its game is
 * waiting or in play only a sign-out closes it: "Log out" on that device, or a sign-in on another
 * device (one device per account), at once, with TOKEN_EXPIRED and the reason "Signed out" or
 * "Signed in on another device". A session that runs out during the game is read again when the
 * game ends ("Session expired").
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
  z.object({ type: z.literal('offer_rematch') }),
  z.object({ type: z.literal('accept_rematch') }),
  z.object({ type: z.literal('decline_rematch') }),
  z.object({ type: z.literal('takeback') }),
  z.object({ type: z.literal('request_hint') }),
]);

export type ClientMessage = z.infer<typeof clientMessage>;

export type ServerMessage =
  | { type: 'authenticated'; player: PlayerView }
  | { type: 'game_state'; game: GameView; yourColor: Color }
  | { type: 'opponent_presence'; connected: boolean }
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
   * The game left server memory: rematch window over, rematch started (connect to
   * game.rematch.nextGameId), cancelled, or removed. Sent after the last 'game_state'.
   * Don't reconnect to this game.
   */
  GAME_ENDED: 4000,
  /** No session cookie, or its session is unknown, expired or ended: sign in again. */
  AUTH_FAILED: 4401,
  /** The game exists, but you are not one of its players. Don't reconnect. */
  NOT_A_PLAYER: 4403,
  /** No such game in server memory (never existed, or already removed). Don't reconnect. */
  GAME_NOT_FOUND: 4404,
  /**
   * The session this connection was opened with ended while connected (GitHub issues #2, #131):
   * signed out on this device (reason "Signed out", at once) or expired (reason "Session
   * expired"; while the connection's game is waiting or being played, only once it finishes:
   * a player in a game may finish it).
   * Check over HTTP whether the browser is still signed in; if not, sign in again. (Until
   * frontend #123 the page calls POST /auth/refresh, which answers 401: then it shows sign-in.)
   */
  TOKEN_EXPIRED: 4409,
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
} as const;
