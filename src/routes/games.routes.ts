import { Router } from 'express';
import { createBotGame } from '../controllers/bots.controller.js';
import { cancelGame, createGame, getGame, joinGame } from '../controllers/games.controller.js';
import { limitPerPlayer } from '../middlewares/limit-per-player.js';
import { requirePlayer } from '../middlewares/require-player.js';

/** Any game, by its id. Your own lists (current games, past games, stats) are under /me. */
export const gamesRoutes: Router = Router();

gamesRoutes.post('/', requirePlayer, createGame); // create a game, get its shareable id
// a game against the computer (#62), active at once; at most 30 started per player an hour
gamesRoutes.post(
  '/bot',
  requirePlayer,
  limitPerPlayer({
    limit: 30,
    windowMs: 3_600_000,
    message: 'You have started a lot of games against the computer: try again later',
  }),
  createBotGame,
);
gamesRoutes.get('/:id', getGame); // look at a live game (e.g. a page opened from a shared link)
gamesRoutes.post('/:id/join', requirePlayer, joinGame); // take the empty seat
gamesRoutes.delete('/:id', requirePlayer, cancelGame); // the creator cancels before anyone joined
