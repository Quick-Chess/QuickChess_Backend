import { Router } from 'express';
import { createBotGameHandler } from '../controllers/bots.controller.js';
import {
  cancelGameHandler,
  createGameHandler,
  getLiveGameHandler,
} from '../controllers/games.controller.js';
import { requireCurrentPlayer, requirePlayer } from '../middlewares/require-player.js';

/**
 * Live games, by their id. Your own lists (current games, past games, stats) are under /me.
 * Every route needs a signed-in player (GitHub issue #188): the guard is on the router, so a route
 * added here later is never public by mistake.
 *
 * Starting a game (every POST) reads the session from the database, not the 5-minute cookie
 * cache (requireCurrentPlayer, #215): a deleted account's copied cookie gets 401 MISSING_TOKEN.
 * Taking a seat is a WebSocket message, and the socket reads the database already.
 */
export const gamesRouter: Router = Router();

gamesRouter.use((req, res, next) =>
  (req.method === 'POST' ? requireCurrentPlayer : requirePlayer)(req, res, next),
);

gamesRouter.post('/', createGameHandler); // create a game, get its shareable id
// a game against the computer (#62), active at once. No limit on how many are started (#195):
// one bot game at a time per player and MAX_BOT_GAMES protect the engine.
gamesRouter.post('/bot', createBotGameHandler);
gamesRouter.get('/:id', getLiveGameHandler); // your live game (its players only; anyone else: 404)
// Taking the empty seat is a WebSocket message, 'join' (#222): there is no POST /games/:id/join.
gamesRouter.delete('/:id', cancelGameHandler); // the creator cancels before anyone joined
