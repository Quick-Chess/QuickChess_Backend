import { Router } from 'express';
import { cancelGame, createGame, getGame, joinGame } from '../controllers/games.controller.js';
import { requirePlayer } from '../middlewares/require-player.js';

/** Any game, by its id. Your own lists (current games, past games, stats) are under /me. */
export const gamesRoutes: Router = Router();

gamesRoutes.post('/', requirePlayer, createGame); // create a game, get its shareable id
gamesRoutes.get('/:id', getGame); // look at a live game (e.g. a page opened from a shared link)
gamesRoutes.post('/:id/join', requirePlayer, joinGame); // take the empty seat
gamesRoutes.delete('/:id', requirePlayer, cancelGame); // the creator cancels before anyone joined
