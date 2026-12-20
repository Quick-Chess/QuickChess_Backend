/**
 * Players: the logged-in user behind a request or WebSocket connection.
 *
 * The access token in the session cookie says who it is, so no database call is needed.
 * One rule for both HTTP (middlewares/require-player.ts) and the WebSocket (ws-server.ts).
 */
import type { Player } from '../game/types.js';
import type { SessionTokens } from '../lib/auth/session-cookies.js';
import { checkAccessToken, readAccessToken } from '../lib/auth/tokens.js';
import type { PlayerLogFields } from '../lib/request-context/index.js';

/** Why there is no player. The values are the HTTP error codes. */
export type SessionProblem = 'MISSING_TOKEN' | 'TOKEN_EXPIRED' | 'INVALID_TOKEN';

/** The 401 message (HTTP) and the close reason (WebSocket) for each problem. */
export const SESSION_PROBLEM_MESSAGES: Record<SessionProblem, string> = {
  MISSING_TOKEN: 'Not logged in',
  TOKEN_EXPIRED: 'Access expired',
  INVALID_TOKEN: 'Unknown or expired session',
};

/**
 * The player these session tokens belong to, or why there is none:
 *   no session cookie                             → MISSING_TOKEN: log in
 *   no valid access token, but a refresh token    → TOKEN_EXPIRED: renew (POST /auth/refresh),
 *                                                   then try again
 *   anything else                                 → INVALID_TOKEN: log in
 *
 * sessionExpiresAt: when the access token runs out (ms since 1970). The WebSocket uses it to
 * close a connection that stays open longer than that (GitHub issue #2).
 */
export async function authenticatePlayer(
  tokens: SessionTokens,
): Promise<{ player: Player; sessionExpiresAt: number } | { problem: SessionProblem }> {
  if (!tokens.access && !tokens.refresh) return { problem: 'MISSING_TOKEN' };

  const tokenUser = tokens.access && (await readAccessToken(tokens.access));
  if (tokenUser) {
    return {
      player: { playerId: tokenUser.userId, name: tokenUser.username },
      sessionExpiresAt: tokenUser.expiresAt,
    };
  }

  return { problem: tokens.refresh ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN' };
}

/**
 * The player an app's bearer access token belongs to (GitHub issue #99), or why there is none:
 *   expired → TOKEN_EXPIRED: renew (POST /auth/refresh with the refresh token), then try again
 *   fake    → INVALID_TOKEN: log in
 */
export async function authenticateBearer(
  accessToken: string,
): Promise<{ player: Player; sessionExpiresAt: number } | { problem: SessionProblem }> {
  const result = await checkAccessToken(accessToken);
  if (result === 'expired') return { problem: 'TOKEN_EXPIRED' };
  if (result === 'invalid') return { problem: 'INVALID_TOKEN' };
  return {
    player: { playerId: result.userId, name: result.username },
    sessionExpiresAt: result.expiresAt,
  };
}

/** Who this player is, for log entries. */
export function getPlayerLogFields({ playerId, name }: Player): PlayerLogFields {
  return { userId: playerId, username: name };
}
