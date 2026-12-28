/**
 * Protects a route: only a signed-in user may call it.
 *
 *   router.post('/games', requirePlayer, createGame);
 *
 * Who is calling comes from the better-auth session cookie (services/players.service.ts), for the
 * website and the Android app alike (GitHub issue #131).
 *
 * The player is stored in `res.locals` (Express's per-request storage object); controllers read
 * it with getPlayer(res), and GET /me the account with getSessionUser(res).
 *
 *   a valid session   → go on (most requests: no database read, the 5-minute cookie cache)
 *   none, or ended    → 401 MISSING_TOKEN: sign in again
 *   ended by a sign-in on another device → 401 SIGNED_IN_ELSEWHERE (one device per account)
 *
 * requireCurrentPlayer is the same, but reads the session from the database, never from the
 * 5-minute cookie cache (players.service.ts `uncached`). Starting a game uses it (GitHub issue
 * #215): a copied cookie of a deleted account (or of a session that has ended) can't put a game
 * in memory for that account. Starting a game is rare, so the extra read costs little.
 */
import type { RequestHandler, Response } from 'express';
import type { Player } from '../game/types.js';
import { readClientKind } from '../lib/auth/app-client.js';
import { InternalError, UnauthorizedError } from '../lib/errors/index.js';
import { setRequestPlayer } from '../lib/request-context/index.js';
import {
  getPlayerLogFields,
  readPlayerSession,
  whyNotSignedIn,
  type PublicUser,
  type ReadSessionOptions,
} from '../services/players.service.js';
import { recordPlayerSeen } from '../services/insights/live-metrics.js';

function requirePlayerWith(options: ReadSessionOptions): RequestHandler {
  return async (req, res, next) => {
    const session = await readPlayerSession(req.headers, options);
    if (!session) {
      const why = whyNotSignedIn(req.headers);
      throw new UnauthorizedError(why.message, { code: why.code });
    }

    // A renewed session comes with a new cookie: the browser keeps it, also on a 4xx answer.
    if (session.setCookies.length > 0) res.append('Set-Cookie', session.setCookies);

    const { player } = session;
    res.locals.player = player;
    res.locals.sessionUser = session.user;
    setRequestPlayer(getPlayerLogFields(player)); // the logs of this request now say who it was
    recordPlayerSeen(player.playerId, readClientKind(req.headers)); // "online now" (#106)
    next();
  };
}

/** A signed-in player; the session may come from the 5-minute cookie cache. */
export const requirePlayer: RequestHandler = requirePlayerWith({});

/** A signed-in player whose session is in the database now (#215): for starting a game. */
export const requireCurrentPlayer: RequestHandler = requirePlayerWith({ uncached: true });

/** The player making this request. Only works on routes protected by requirePlayer. */
export function getPlayer(res: Response): Player {
  const player = res.locals.player as Player | undefined;
  // A developer mistake (route forgot requirePlayer), not the client's fault → 500.
  if (!player) throw new InternalError('getPlayer() called on a route without requirePlayer');
  return player;
}

/** The signed-in account, as the browser sees it. Routes with requirePlayer only. */
export function getSessionUser(res: Response): PublicUser {
  const user = res.locals.sessionUser as PublicUser | undefined;
  if (!user) throw new InternalError('getSessionUser() called on a route without requirePlayer');
  return user;
}
