/**
 * Players: the signed-in user behind a request or WebSocket connection (GitHub issue #131).
 *
 * The session cookie (qc.session_token) is a better-auth session (src/auth/auth.ts). One rule for
 * both HTTP (middlewares/require-player.ts) and the WebSocket (ws-server.ts):
 *   a valid session   → the player, the session's id and when it ends
 *   anything else     → undefined: 401 MISSING_TOKEN / close 4401, sign in again
 * There is no "renew and try again" any more: better-auth renews a session by itself while it is
 * used (SESSION in auth.ts), so a session that is gone is gone.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { fromNodeHeaders } from 'better-auth/node';
import { getAuth } from '../auth/auth.js';
import type { Player } from '../game/types.js';
import type { PlayerLogFields } from '../lib/request-context/index.js';

/** The 401 code and message (HTTP) and the close reason (WebSocket) without a session. */
export const NOT_SIGNED_IN = { code: 'MISSING_TOKEN', message: 'Not logged in' } as const;

/** A user as the browser sees it: no id. */
export interface PublicUser {
  username: string;
  email: string;
  createdAt: Date;
}

export interface PlayerSession {
  player: Player;
  /** For GET /me. */
  user: PublicUser;
  /** better-auth's session id: its WebSocket connections close when it ends. */
  sessionId: string;
  /** When the session ends unless it is used again (ms since 1970). */
  expiresAt: number;
  /**
   * Cookies to send back (Set-Cookie): a renewed session or a refreshed cache. HTTP forwards
   * them, or the browser's cookie would run out 7 days after sign-in however often it is used.
   */
  setCookies: string[];
}

export interface ReadSessionOptions {
  /**
   * For the WebSocket, whose connections live long and can't receive cookies:
   * - read the database, not the 5-minute cookie cache (auth.ts SESSION), so a session ended
   *   elsewhere is refused at once;
   * - never renew the session. A renewal sets a new 7-day cookie, which a socket can't deliver;
   *   the row would then look recently renewed, so the next HTTP request wouldn't renew it
   *   either, and the browser's cookie would run out while the session is still valid. Only
   *   HTTP requests, which can set the cookie, renew sessions. (PR #163 review)
   */
  fresh?: boolean;
}

/** The session the request's cookies belong to, or undefined (none, expired or ended). */
export async function readPlayerSession(
  headers: IncomingHttpHeaders,
  { fresh = false }: ReadSessionOptions = {},
): Promise<PlayerSession | undefined> {
  const { headers: responseHeaders, response } = await getAuth().api.getSession({
    headers: fromNodeHeaders(headers),
    query: fresh ? { disableCookieCache: true, disableRefresh: true } : {},
    returnHeaders: true,
  });
  if (!response) return undefined;

  const { session, user } = response;
  // Every account has a username (sign-up requires one, auth.ts); `name` is the same value.
  const name = user.username ?? user.name;
  return {
    player: { playerId: user.id, name },
    user: { username: name, email: user.email, createdAt: user.createdAt },
    sessionId: session.id,
    expiresAt: session.expiresAt.getTime(),
    setCookies: responseHeaders.getSetCookie(),
  };
}

/** Who this player is, for log entries. */
export function getPlayerLogFields({ playerId, name }: Player): PlayerLogFields {
  return { userId: playerId, username: name };
}
