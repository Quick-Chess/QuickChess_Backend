/**
 * Protects a route: only a logged-in user may call it.
 *
 *   router.post('/games', requirePlayer, createGame);
 *
 * Reads the session cookies (lib/auth/session-cookies.ts) and stores the player in `res.locals`
 * (Express's per-request storage object). Controllers read it with getPlayer(res).
 *
 *   valid access token     → go on (no database call)
 *   access token expired   → 401 TOKEN_EXPIRED: the page renews it (POST /auth/refresh)
 *                            and repeats the request
 *   none                   → 401: log in
 */
import type { RequestHandler, Response } from 'express';
import type { Player } from '../game/types.js';
import { readSessionTokens } from '../lib/auth/session-cookies.js';
import { InternalError, UnauthorizedError } from '../lib/errors/index.js';
import { setRequestPlayer } from '../lib/request-context/index.js';
import {
  SESSION_PROBLEM_MESSAGES,
  authenticatePlayer,
  getPlayerLogFields,
} from '../services/players.service.js';

export const requirePlayer: RequestHandler = async (req, res, next) => {
  const session = await authenticatePlayer(readSessionTokens(req.headers.cookie));
  if ('problem' in session) {
    throw new UnauthorizedError(SESSION_PROBLEM_MESSAGES[session.problem], {
      code: session.problem,
    });
  }

  const { player } = session;
  res.locals.player = player;
  setRequestPlayer(getPlayerLogFields(player)); // the logs of this request now say who it was
  next();
};

/** The player making this request. Only works on routes protected by requirePlayer. */
export function getPlayer(res: Response): Player {
  const player = res.locals.player as Player | undefined;
  // A developer mistake (route forgot requirePlayer), not the client's fault → 500.
  if (!player) throw new InternalError('getPlayer() called on a route without requirePlayer');
  return player;
}
