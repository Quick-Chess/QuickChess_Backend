/**
 * Protects a route: only a logged-in user may call it.
 *
 *   router.post('/games', requirePlayer, createGame);
 *
 * Who is calling comes from ONE of:
 *   - the session cookies (websites; lib/auth/session-cookies.ts)
 *   - "Authorization: Bearer <access token>" (the mobile apps, GitHub issue #99)
 * A request with both is refused (400 MULTIPLE_CREDENTIALS): it can't be a real client, and
 * picking one would hide a bug.
 *
 * The player is stored in `res.locals` (Express's per-request storage object); controllers read
 * it with getPlayer(res).
 *
 *   valid access token     → go on (no database call)
 *   access token expired   → 401 TOKEN_EXPIRED: renew it (POST /auth/refresh), repeat the request
 *   none                   → 401: log in
 */
import type { RequestHandler, Response } from 'express';
import type { Player } from '../game/types.js';
import { readBearerToken, readClientKind } from '../lib/auth/app-client.js';
import { readSessionTokens } from '../lib/auth/session-cookies.js';
import { BadRequestError, InternalError, UnauthorizedError } from '../lib/errors/index.js';
import { setRequestPlayer } from '../lib/request-context/index.js';
import {
  SESSION_PROBLEM_MESSAGES,
  authenticateBearer,
  authenticatePlayer,
  getPlayerLogFields,
} from '../services/players.service.js';
import { recordPlayerSeen } from '../services/insights/live-metrics.js';

export const requirePlayer: RequestHandler = async (req, res, next) => {
  const bearer = readBearerToken(req.headers.authorization);
  const cookies = readSessionTokens(req.headers.cookie);
  if (bearer && (cookies.access || cookies.refresh)) {
    throw new BadRequestError('Send either the session cookie or a bearer token, not both', {
      code: 'MULTIPLE_CREDENTIALS',
    });
  }

  const session = bearer ? await authenticateBearer(bearer) : await authenticatePlayer(cookies);
  if ('problem' in session) {
    throw new UnauthorizedError(SESSION_PROBLEM_MESSAGES[session.problem], {
      code: session.problem,
    });
  }

  const { player } = session;
  res.locals.player = player;
  res.locals.sessionExpiresAt = session.sessionExpiresAt;
  setRequestPlayer(getPlayerLogFields(player)); // the logs of this request now say who it was
  recordPlayerSeen(player.playerId, readClientKind(req.headers)); // "online now" (#106)
  next();
};

/** The player making this request. Only works on routes protected by requirePlayer. */
export function getPlayer(res: Response): Player {
  const player = res.locals.player as Player | undefined;
  // A developer mistake (route forgot requirePlayer), not the client's fault → 500.
  if (!player) throw new InternalError('getPlayer() called on a route without requirePlayer');
  return player;
}

/** When the caller's access token runs out (ms since 1970). Routes with requirePlayer only. */
export function getSessionExpiresAt(res: Response): number {
  const expiresAt = res.locals.sessionExpiresAt as number | undefined;
  if (expiresAt === undefined) {
    throw new InternalError('getSessionExpiresAt() called on a route without requirePlayer');
  }
  return expiresAt;
}
