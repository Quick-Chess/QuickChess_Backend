import { Router } from 'express';
import {
  getMeHandler,
  getMyCurrentGameHandler,
  getMyStatsHandler,
  getPastGameHandler,
  listPastGamesHandler,
} from '../controllers/me.controller.js';
import { requirePlayer } from '../middlewares/require-player.js';

/**
 * The signed-in user's own data. Every route needs a signed-in player (GitHub issue #188): the
 * guard is on the router, so a route added here later is never public by mistake.
 */
export const meRouter: Router = Router();

meRouter.use(requirePlayer);

meRouter.get('/', getMeHandler); // who am I? (also: am I still logged in?)
meRouter.get('/game', getMyCurrentGameHandler); // your game waiting or in progress, or null (#175)
meRouter.get('/stats', getMyStatsHandler); // your wins / losses / draws
meRouter.get('/past-games', listPastGamesHandler); // your finished games, by page
meRouter.get('/past-games/:id', getPastGameHandler); // one finished game, to replay
