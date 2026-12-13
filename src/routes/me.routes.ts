import { Router } from 'express';
import {
  getMe,
  getMyStats,
  getPastGame,
  listMyCurrentGames,
  listPastGames,
} from '../controllers/me.controller.js';
import { requirePlayer } from '../middlewares/require-player.js';

/** The logged-in user's own data. */
export const meRoutes: Router = Router();

meRoutes.get('/', requirePlayer, getMe); // who am I? (also: am I still logged in?)
meRoutes.get('/games', requirePlayer, listMyCurrentGames); // your games waiting or in progress
meRoutes.get('/stats', requirePlayer, getMyStats); // your wins / losses / draws
meRoutes.get('/past-games', requirePlayer, listPastGames); // your finished games, by page
meRoutes.get('/past-games/:id', requirePlayer, getPastGame); // one finished game, to replay
