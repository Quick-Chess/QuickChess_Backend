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
import { wasReplacedBySignInElsewhere } from './session-events.js';

/** The 401 code and message (HTTP) and the close reason (WebSocket) without a session. */
export const NOT_SIGNED_IN = { code: 'MISSING_TOKEN', message: 'Not logged in' } as const;

/**
 * The same, when the session was ended by a sign-in on another device (one device per account,
 * #131): the app tells the player why they were signed out.
 */
export const SIGNED_IN_ELSEWHERE = {
  code: 'SIGNED_IN_ELSEWHERE',
  message: 'Signed in on another device',
} as const;

/** better-auth's session cookie (auth.ts: cookiePrefix "qc"). */
const SESSION_COOKIE = 'qc.session_token';

/**
 * The session token in a Cookie header, if any. The cookie is signed: "<token>.<signature>",
 * URL-encoded. Only for telling the player why a session is gone, never to sign anyone in
 * (better-auth checks the signature for that).
 */
export function readSessionToken(cookieHeader: string | undefined): string | undefined {
  for (const part of (cookieHeader ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== SESSION_COOKIE) continue;
    try {
      const value = decodeURIComponent(rest.join('='));
      const dot = value.lastIndexOf('.');
      return dot > 0 ? value.slice(0, dot) : undefined;
    } catch {
      return undefined; // broken encoding: no token
    }
  }
  return undefined;
}

/** Why a request without a valid session has none: signed in elsewhere, or just not signed in. */
export function whyNotSignedIn(
  headers: IncomingHttpHeaders,
): typeof NOT_SIGNED_IN | typeof SIGNED_IN_ELSEWHERE {
  const token = readSessionToken(headers.cookie);
  return token && wasReplacedBySignInElsewhere(token) ? SIGNED_IN_ELSEWHERE : NOT_SIGNED_IN;
}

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
  /** 'user' or 'admin' (the admin plugin, GitHub issue #133): requireAdmin checks it. */
  role: string;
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
  /**
   * For the admin routes (requireAdmin, GitHub issues #133, #8): read the database, not the
   * 5-minute cookie cache, so a signed-out, banned or demoted admin session is refused at once.
   * Admin requests are few, so the extra read costs little. Unlike `fresh`, it is still renewed
   * (HTTP can set the cookie).
   */
  uncached?: boolean;
}

/** The session the request's cookies belong to, or undefined (none, expired or ended). */
export async function readPlayerSession(
  headers: IncomingHttpHeaders,
  { fresh = false, uncached = false }: ReadSessionOptions = {},
): Promise<PlayerSession | undefined> {
  const query = fresh
    ? { disableCookieCache: true, disableRefresh: true }
    : uncached
      ? { disableCookieCache: true }
      : {};
  const { headers: responseHeaders, response } = await getAuth().api.getSession({
    headers: fromNodeHeaders(headers),
    query,
    returnHeaders: true,
  });
  if (!response) return undefined;

  const { session, user } = response;
  // Every account has a username (sign-up requires one, auth.ts); `name` is the same value.
  const name = user.username ?? user.name;
  return {
    player: { playerId: user.id, name },
    user: { username: name, email: user.email, createdAt: user.createdAt },
    role: user.role ?? 'user',
    sessionId: session.id,
    expiresAt: session.expiresAt.getTime(),
    setCookies: responseHeaders.getSetCookie(),
  };
}

/** Who this player is, for log entries. */
export function getPlayerLogFields({ playerId, name }: Player): PlayerLogFields {
  return { userId: playerId, username: name };
}
