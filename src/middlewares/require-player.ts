/**
 * Protects a route: only a player (guest or logged-in user) may call it.
 *
 *   router.post('/games', requirePlayer, createGame);
 *
 * Reads `Authorization: Bearer <guest token or login token>` and stores the player in
 * `res.locals` (Express's per-request storage object). Controllers read it with
 * getPlayer(res). Missing or unknown token → 401, and the controller never runs.
 */
import type { RequestHandler, Response } from 'express';
import type { Player } from '../game/types.js';
import { InternalError, UnauthorizedError } from '../lib/errors/index.js';
import { findPlayerByToken } from '../services/players.service.js';

const BEARER_PREFIX = 'bearer ';

/** The token from an `Authorization: Bearer <token>` header, or undefined. */
export function readBearerToken(header: string | undefined): string | undefined {
  if (!header?.toLowerCase().startsWith(BEARER_PREFIX)) return undefined;
  const token = header.slice(BEARER_PREFIX.length).trim();
  return token || undefined;
}

export const requirePlayer: RequestHandler = async (req, res, next) => {
  const token = readBearerToken(req.headers.authorization);
  if (!token) {
    throw new UnauthorizedError('Missing or invalid Authorization header', {
      code: 'MISSING_TOKEN',
    });
  }

  const player = await findPlayerByToken(token);
  if (!player) {
    // Unknown guest token (e.g. after a server restart) or an expired/invalid login token.
    throw new UnauthorizedError('Unknown or expired token', { code: 'INVALID_TOKEN' });
  }

  res.locals.player = player;
  next();
};

/** The player making this request. Only works on routes protected by requirePlayer. */
export function getPlayer(res: Response): Player {
  const player = res.locals.player as Player | undefined;
  // A developer mistake (route forgot requirePlayer), not the client's fault → 500.
  if (!player) throw new InternalError('getPlayer() called on a route without requirePlayer');
  return player;
}
