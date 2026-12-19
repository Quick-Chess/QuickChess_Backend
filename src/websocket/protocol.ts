/**
 * The WebSocket message protocol: every message is one JSON object with a `type`.
 *
 * Who is connecting comes from the session cookie sent with the connection request (no message
 * needed). Wait for 'authenticated' before sending anything.
 *
 * Browser → server (validated with zod, like HTTP request bodies):
 *   { type: 'enter_game', gameId }   start receiving updates for a game you play in
 *   { type: 'move', gameId, from, to, promotion? }
 *                                    play a move, e.g. from 'e2' to 'e4'; promotion
 *                                    ('q','r','b','n') only when a pawn reaches the last rank.
 *                                    On success both players receive the new 'game_state'.
 *   { type: 'resign', gameId }       give up; the opponent wins
 *   { type: 'offer_draw', gameId }   offer a draw (open until answered or the next move)
 *   { type: 'accept_draw', gameId }  accept the opponent's draw offer
 *   { type: 'decline_draw', gameId } decline the opponent's draw offer
 *   { type: 'offer_rematch', gameId }     after the end: offer another game to the same opponent
 *   { type: 'accept_rematch', gameId }    accept it: a new game starts (colors swapped);
 *                                         game.rematch.nextGameId tells both browsers its id
 *   { type: 'decline_rematch', gameId }   decline it
 *
 * Leaving the game page during an active game (closing it, switching to another tab or app)
 * closes the connection; being away for 1 minute loses (see DISCONNECT_TIMEOUT_MS). Before
 * anyone joins, the creator being away for 1 minute removes the game (CREATOR_AWAY_TIMEOUT_MS).
 *
 * Server → browser:
 *   { type: 'authenticated', player }          the session cookie was accepted
 *   { type: 'game_state', game, yourColor }    the full current state of your game; game.clock
 *                                              is the time left at the moment of sending
 *   { type: 'opponent_presence', connected }   whether the opponent has the game open; sent when
 *                                              you enter a game and whenever it changes
 *   { type: 'error', code, message, details? } something you sent was refused
 *
 * Authentication failures close the connection with a code from CLOSE_CODES instead of an
 * 'error' message: an unauthenticated connection has nothing else to do. The session is checked
 * again while connected: when the access token runs out or the user logs out, the connection is
 * closed with TOKEN_EXPIRED (GitHub issue #2). A message that arrives after the token ran out is
 * not handled: it gets an error TOKEN_EXPIRED, then the close.
 *
 * Limits (GitHub issue #1; values in .env): messages per connection (over it: the message is
 * ignored and an error RATE_LIMITED is sent, at most once a second; repeated → closed with 4429)
 * and open connections per player (one more → closed with 4429).
 */
import { z } from 'zod';
import { GAME_ID_PATTERN } from '../game/game-id.js';
import type { Color, GameView, PlayerView } from '../game/types.js';

/** A square name: file a–h, rank 1–8, e.g. "e4". */
const square = z.string().regex(/^[a-h][1-8]$/, 'Must be a square like "e4"');

const gameId = z.string().regex(GAME_ID_PATTERN, 'Must be a valid game id');

export const clientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('enter_game'), gameId }),
  z.object({
    type: z.literal('move'),
    gameId,
    from: square,
    to: square,
    promotion: z.enum(['q', 'r', 'b', 'n'], { error: 'Must be "q", "r", "b" or "n"' }).optional(),
  }),
  z.object({ type: z.literal('resign'), gameId }),
  z.object({ type: z.literal('offer_draw'), gameId }),
  z.object({ type: z.literal('accept_draw'), gameId }),
  z.object({ type: z.literal('decline_draw'), gameId }),
  z.object({ type: z.literal('offer_rematch'), gameId }),
  z.object({ type: z.literal('accept_rematch'), gameId }),
  z.object({ type: z.literal('decline_rematch'), gameId }),
]);

/** Every message that is an action on a game (everything except enter_game). */
export type GameActionMessage = Exclude<ClientMessage, { type: 'enter_game' }>;

export type ClientMessage = z.infer<typeof clientMessage>;

export type ServerMessage =
  | { type: 'authenticated'; player: PlayerView }
  | { type: 'game_state'; game: GameView; yourColor: Color }
  | { type: 'opponent_presence'; connected: boolean }
  | { type: 'error'; code: string; message: string; details?: unknown };

/**
 * WebSocket close codes. 4000–4999 are free for applications to use.
 * The browser sees them in the `close` event (`event.code`, `event.reason`).
 */
export const CLOSE_CODES = {
  /** Server is stopping (standard code: "going away"). */
  SERVER_SHUTDOWN: 1001,
  /** No session cookie, or its token is unknown or expired. */
  AUTH_FAILED: 4401,
  /**
   * Renew the session (POST /auth/refresh), then connect again. Sent when connecting with an
   * expired access token, when it runs out while connected (reason "Access expired"), and when
   * the user logs out (reason "Logged out"; GitHub issue #2). If the renewal fails: log in.
   */
  TOKEN_EXPIRED: 4409,
  /**
   * Too many messages (RATE_LIMITED warnings ignored), or this player already has
   * WS_MAX_CONNECTIONS_PER_PLAYER connections open. Don't reconnect automatically.
   */
  TOO_MANY_REQUESTS: 4429,
} as const;
