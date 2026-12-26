import { Router } from 'express';
import { createBotGame } from '../controllers/bots.controller.js';
import { cancelGame, createGame, getGame, joinGame } from '../controllers/games.controller.js';
import { limitPerPlayer } from '../middlewares/limit-per-player.js';
import { requirePlayer } from '../middlewares/require-player.js';

/**
 * Live games, by their id. Your own lists (current games, past games, stats) are under /me.
 * Every route needs a signed-in player (GitHub issue #188): the guard is on the router, so a route
 * added here later is never public by mistake.
 */
export const gamesRoutes: Router = Router();

gamesRoutes.use(requirePlayer);

gamesRoutes.post('/', createGame); // create a game, get its shareable id
// a game against the computer (#62), active at once; at most 30 started per player an hour
gamesRoutes.post(
  '/bot',
  limitPerPlayer({
    limit: 30,
    windowMs: 3_600_000,
    message: 'You have started a lot of games against the computer: try again later',
  }),
  createBotGame,
);
gamesRoutes.get('/:id', getGame); // your live game (its players only; anyone else: 404)
gamesRoutes.post('/:id/join', joinGame); // take the empty seat (anyone signed in with the link)
gamesRoutes.delete('/:id', cancelGame); // the creator cancels before anyone joined
