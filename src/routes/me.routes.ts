import { Router } from 'express';
import {
  getMe,
  getMyCurrentGame,
  getMyStats,
  getPastGame,
  listPastGames,
} from '../controllers/me.controller.js';
import { requirePlayer } from '../middlewares/require-player.js';

/**
 * The signed-in user's own data. Every route needs a signed-in player (GitHub issue #188): the
 * guard is on the router, so a route added here later is never public by mistake.
 */
export const meRoutes: Router = Router();

meRoutes.use(requirePlayer);

meRoutes.get('/', getMe); // who am I? (also: am I still logged in?)
meRoutes.get('/game', getMyCurrentGame); // your game waiting or in progress, or null (#175)
meRoutes.get('/stats', getMyStats); // your wins / losses / draws
meRoutes.get('/past-games', listPastGames); // your finished games, by page
meRoutes.get('/past-games/:id', getPastGame); // one finished game, to replay
