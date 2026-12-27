import { Router } from 'express';
import { createBotGameHandler } from '../controllers/bots.controller.js';
import {
  cancelGameHandler,
  createGameHandler,
  getLiveGameHandler,
  joinGameHandler,
} from '../controllers/games.controller.js';
import { requirePlayer } from '../middlewares/require-player.js';

/**
 * Live games, by their id. Your own lists (current games, past games, stats) are under /me.
 * Every route needs a signed-in player (GitHub issue #188): the guard is on the router, so a route
 * added here later is never public by mistake.
 */
export const gamesRouter: Router = Router();

gamesRouter.use(requirePlayer);

gamesRouter.post('/', createGameHandler); // create a game, get its shareable id
// a game against the computer (#62), active at once. No limit on how many are started (#195):
// one bot game at a time per player and MAX_BOT_GAMES protect the engine.
gamesRouter.post('/bot', createBotGameHandler);
gamesRouter.get('/:id', getLiveGameHandler); // your live game (its players only; anyone else: 404)
gamesRouter.post('/:id/join', joinGameHandler); // take the empty seat (anyone signed in with the link)
gamesRouter.delete('/:id', cancelGameHandler); // the creator cancels before anyone joined
